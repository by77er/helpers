#!/usr/bin/env node
// After a deploy, make the Worker ready, from the environment (a GitHub environment's secrets and variables in
// the deploy workflow). Each step is idempotent, so every deploy runs them all:
// 1. The Worker's secrets: DISCORD_BOT_TOKEN, DISCORD_PUBLIC_KEY, DISCORD_CLIENT_SECRET, ADMIN_TOKEN, and
//    TELEGRAM_BOT_TOKEN when it's set, in one `wrangler secret bulk` (JSON on stdin).
// 2. The nest API client, one of three ways:
//    - NEST_CLIENT_TOKEN (least privilege: the operator made the client, with scripts/nest-client.mjs): it goes
//      into the Worker's secret as it is, and the grant is the operator's to change.
//    - NEST_ADMIN_TOKEN (fully automatic): scripts/nest-client.mjs makes the client the first time, its token
//      straight into the Worker's NEST_CLIENT_TOKEN, and afterwards updates its grant (services from
//      NEST_MCP_SERVICES, limits from NEST_MAX_AGENTS, NEST_MAX_SANDBOXES, NEST_MAX_KEYS).
//    - Neither: the token is already in the Worker, put there by the "nest client (discord)" workflow (which
//      holds the admin token in an environment of its own). Without it, steps 3 and 4 wait, with a warning.
// 3. nest's events webhook, once: only while the Worker has no NEST_WEBHOOK_SECRET, it asks nest for one
//    (POST /admin/nest-webhook) and stores the secret nest shows once.
// 4. POST /admin/setup: the catalog, the slash commands, Discord's interactions URL, the gateway, and the Telegram
//    bot's webhook.
// No value is ever printed. Under GitHub Actions, the values made here are masked as well.

import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run as nestClient, wranglerVars } from "./nest-client.mjs";

export const WORKER_SECRETS = ["DISCORD_BOT_TOKEN", "DISCORD_PUBLIC_KEY", "DISCORD_CLIENT_SECRET", "ADMIN_TOKEN"];

/** Run `npx wrangler <args>` with `input` on stdin; its stdout. Throws on a non-zero exit. */
export function wrangler(spawnFn, cwd, args, input = "") {
  return new Promise((resolve, reject) => {
    const child = spawnFn("npx", ["wrangler", ...args], { cwd, stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (d) => {
      out += d;
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`wrangler ${args.slice(0, 2).join(" ")} exited ${code}`))));
    child.stdin.end(input);
  });
}

/** The services to grant: NEST_MCP_SERVICES, split on whitespace and commas. */
export const services = (raw) => (raw ?? "").split(/[\s,]+/).filter(Boolean);

/** POST to the bot's admin route, retried while the new version (and its secrets) takes over. */
async function adminCall(io, bot, path, adminToken) {
  for (let attempt = 1; ; attempt++) {
    const res = await io.fetch(`${bot}${path}`, { method: "POST", headers: { authorization: `Bearer ${adminToken}` } });
    const text = await res.text();
    if (res.ok) return text ? JSON.parse(text) : {};
    // A just-written secret reaches the Worker's next version within seconds: 401 (its ADMIN_TOKEN) or 503 until then.
    if ((res.status === 401 || res.status >= 500) && attempt < io.attempts) {
      await io.sleep(io.waitMs * attempt);
      continue;
    }
    throw new Error(`POST ${path} answered ${res.status}: ${text.slice(0, 300)}`);
  }
}

export async function provision(io) {
  const env = io.env;
  const missing = WORKER_SECRETS.filter((k) => !env[k]);
  if (missing.length) throw new Error(`set ${missing.join(", ")} (the GitHub environment's secrets)`);
  const mask = (v) => {
    if (env.GITHUB_ACTIONS === "true") io.out(`::add-mask::${v}`);
  };
  const vars = wranglerVars(io.wranglerText);
  const bot = (vars.PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
  if (!/^https:\/\//.test(bot)) throw new Error("wrangler.jsonc has no https PUBLIC_BASE_URL (run scripts/configure.mjs first)");

  // With the client's own token, it goes in with the others (and the admin token, if also set, is never used).
  const own = env.NEST_CLIENT_TOKEN ? { NEST_CLIENT_TOKEN: env.NEST_CLIENT_TOKEN } : {};
  // Optional: the Telegram bot, for the groups whose pins agents read.
  const telegram = env.TELEGRAM_BOT_TOKEN ? { TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN } : {};
  io.err("1/4 The Worker's secrets");
  await wrangler(io.spawn, io.cwd, ["secret", "bulk"], JSON.stringify({ ...Object.fromEntries(WORKER_SECRETS.map((k) => [k, env[k]])), ...own, ...telegram }));

  io.err("2/4 The nest API client");
  if (env.NEST_CLIENT_TOKEN) {
    io.err("NEST_CLIENT_TOKEN given: the Worker uses it; the client's grant is the operator's (scripts/nest-client.mjs).");
  } else if (env.NEST_ADMIN_TOKEN) {
    await makeClient(io, env);
  } else {
    // Neither: the client's token may already be in the Worker (the "nest client" workflow puts it there).
    const held = JSON.parse((await wrangler(io.spawn, io.cwd, ["secret", "list", "--format", "json"])) || "[]");
    if (!held.some((x) => x.name === "NEST_CLIENT_TOKEN")) {
      const note = "The Worker has no nest client token yet: run the \"nest client (discord)\" workflow (Actions tab), which makes the client and deploys again. Steps 3 and 4 wait for it.";
      io.out(env.GITHUB_ACTIONS === "true" ? `::warning::${note}` : note);
      return 0;
    }
    io.err("The Worker already holds its nest client token (the \"nest client\" workflow's).");
  }
  await webhookAndSetup(io, env, bot, mask);
  return 0;
}

async function makeClient(io, env) {
  const argv = ["--to-wrangler", ...services(env.NEST_MCP_SERVICES).flatMap((s) => ["--service", s])];
  for (const [flag, key] of [["--max-agents", "NEST_MAX_AGENTS"], ["--max-sandboxes", "NEST_MAX_SANDBOXES"], ["--max-keys", "NEST_MAX_KEYS"]]) {
    if (env[key]) argv.push(flag, env[key]);
  }
  await nestClient({ argv, env: { NEST_ADMIN_TOKEN: env.NEST_ADMIN_TOKEN, ...(env.GITHUB_ACTIONS ? { GITHUB_ACTIONS: env.GITHUB_ACTIONS } : {}) }, wranglerText: io.wranglerText, fetch: io.fetch, spawn: io.spawn, cwd: io.cwd, out: io.out, err: io.err });
}

async function webhookAndSetup(io, env, bot, mask) {
  io.err("3/4 nest's events webhook");
  const listed = JSON.parse((await wrangler(io.spawn, io.cwd, ["secret", "list", "--format", "json"])) || "[]");
  if (listed.some((s) => s.name === "NEST_WEBHOOK_SECRET")) {
    io.err("Already set: nest's webhook secret stays as it is.");
  } else {
    const r = await adminCall(io, bot, "/admin/nest-webhook", env.ADMIN_TOKEN);
    if (typeof r.secret !== "string" || !r.secret) throw new Error("nest's webhook answer held no secret");
    mask(r.secret);
    await wrangler(io.spawn, io.cwd, ["secret", "put", "NEST_WEBHOOK_SECRET"], r.secret);
    io.err("Set: nest signs its events with a secret only the Worker holds.");
  }

  io.err("4/4 Setup");
  const s = await adminCall(io, bot, "/admin/setup", env.ADMIN_TOKEN);
  io.err(`Catalog: ${[...(s.catalog?.capabilities ?? []), ...(s.catalog?.templates ?? [])].join(", ")}`);
  io.err(`Commands: ${(s.commands ?? []).join(", ")}`);
  io.err(s.interactions?.set ? `Discord's interactions go to ${s.interactions.endpoint}` : `Discord's interactions URL wasn't set (${s.interactions?.error ?? "unknown"}): set ${s.interactions?.endpoint ?? `${bot}/interactions`} in the developer portal`);
  io.err(`Gateway: ${s.gateway?.enabled ? "on" : "off"}${s.gateway?.fatal ? ` (stopped: ${s.gateway.fatal})` : ""}`);
  if (s.telegram) io.err(s.telegram.set ? `Telegram: ${s.telegram.bot ?? "the bot"} sends its updates to ${s.telegram.webhook}` : `Telegram's webhook wasn't set (${s.telegram.error ?? "unknown"})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  provision({
    env: process.env, wranglerText: readFileSync(join(root, "wrangler.jsonc"), "utf8"), fetch: globalThis.fetch, spawn: nodeSpawn, cwd: root,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)), attempts: 6, waitMs: 5000,
    out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`),
  }).then((code) => process.exit(code), (e) => {
    process.stderr.write(`provision: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
