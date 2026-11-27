#!/usr/bin/env node
// Make (or update) the bot's API client in nest: the `discord` client, with a grant that reaches the bot's
// own MCP server, the services a server's admins may connect, and room for agents, sandboxes and API keys.
//
//   NEST_ADMIN_TOKEN=… node scripts/nest-client.mjs [--service https://mcp.linear.app/ …] [--to-wrangler]
//
// - The nest URL, cell and bot URL default to wrangler.jsonc's vars (NEST_CONTROL_PLANE, NEST_CELL,
//   PUBLIC_BASE_URL); flags override them.
// - No client yet: it's created, and its token (shown once by nest) goes to `wrangler secret put
//   NEST_CLIENT_TOKEN` with --to-wrangler, else to stdout alone (everything else goes to stderr).
// - A client already: its grant is updated, keeping what's there (services are added to its mcp_urls; a
//   limit changes only when its flag is given). The token is unchanged, unless --rotate asks for a new one.
// - The admin token is read from NEST_ADMIN_TOKEN only, never a flag, so it stays out of shell history.
// No dependencies: Node 22's fetch.

import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The client's name: the bot's catalog namespace (`NAMESPACE` in src/catalog.ts). */
export const CLIENT_NAME = "discord";

const USAGE = `Make or update the bot's API client in nest.

  NEST_ADMIN_TOKEN=<operator admin token> node scripts/nest-client.mjs [options]

Options:
  --nest <url>          nest's base URL (default: wrangler.jsonc NEST_CONTROL_PLANE)
  --bot <url>           this bot's base URL (default: wrangler.jsonc PUBLIC_BASE_URL)
  --cell <name>         the cell its agents run in (default: wrangler.jsonc NEST_CELL)
  --service <url>       an MCP server admins may connect: exact, or a prefix ending in "/" (repeatable)
  --replace-services    set the services to exactly those given, instead of adding them
  --max-agents <n>      live agents at once (default 50 for a new client)
  --max-sandboxes <n>   live sandboxes at once (default 10 for a new client)
  --max-keys <n>        API keys connections may store (default 20 for a new client)
  --credential <name>   the model credential agents run on (default claude_oauth_token)
  --rotate              an existing client: give it a new token (the old one stops working)
  --to-wrangler         put the token in the Worker's NEST_CLIENT_TOKEN secret instead of printing it
  --dry-run             show what would be sent, and send nothing
  -h, --help            this text`;

/** The flags, parsed. Throws on an unknown one or a missing value. */
export function parseArgs(argv) {
  const o = { services: [], replaceServices: false, rotate: false, toWrangler: false, dryRun: false, help: false };
  const value = (i, flag) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const count = (v, flag) => {
    if (!/^\d+$/.test(v)) throw new Error(`${flag} takes a whole number`);
    return Number(v);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case "--nest": o.nest = value(i++, a); break;
      case "--bot": o.bot = value(i++, a); break;
      case "--cell": o.cell = value(i++, a); break;
      case "--service": o.services.push(value(i++, a)); break;
      case "--replace-services": o.replaceServices = true; break;
      case "--max-agents": o.maxAgents = count(value(i++, a), a); break;
      case "--max-sandboxes": o.maxSandboxes = count(value(i++, a), a); break;
      case "--max-keys": o.maxKeys = count(value(i++, a), a); break;
      case "--credential": o.credential = value(i++, a); break;
      case "--rotate": o.rotate = true; break;
      case "--to-wrangler": o.toWrangler = true; break;
      case "--dry-run": o.dryRun = true; break;
      case "-h": case "--help": o.help = true; break;
      default: throw new Error(`unknown option ${a} (see --help)`);
    }
  }
  return o;
}

/** wrangler.jsonc's `vars`, or {} when it can't be read. Comments are stripped outside strings. */
export function wranglerVars(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else {
      out += c;
    }
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")).vars ?? {};
  } catch {
    return {};
  }
}

/** A base URL without its trailing slash, https only (http for localhost). */
export function baseUrl(raw, what) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${what} isn't a URL: ${raw}`);
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new Error(`${what} must be https: ${raw}`);
  if (u.search || u.hash || u.username || u.password) throw new Error(`${what} has a query, fragment or credentials: ${raw}`);
  return u.href.replace(/\/+$/, "");
}

/** An mcp_urls entry as nest takes it: canonical (as `new URL(u).href` writes it), https, no query, fragment or credentials. */
export function serviceUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`--service isn't a URL: ${raw}`);
  }
  if (u.protocol !== "https:") throw new Error(`--service must be https: ${raw}`);
  if (u.search || u.hash || u.username || u.password) throw new Error(`--service has a query, fragment or credentials: ${raw}`);
  return u.href;
}

const DEFAULTS = { maxAgents: 50, maxSandboxes: 10, maxKeys: 20, credential: "claude_oauth_token" };

/**
 * The grant to send: a new client's from the flags and defaults; an existing client's grant with the flags
 * applied (the bot's MCP URL and the cell always in, services added unless replaced, limits only when given).
 */
export function grantFor(o, existing) {
  const mine = `${o.bot}/mcp`;
  const services = o.services.map(serviceUrl);
  const union = (...lists) => [...new Set(lists.flat())];
  if (!existing) {
    return {
      cells: [o.cell],
      credentials: [o.credential ?? DEFAULTS.credential],
      mcp_urls: union([mine], services),
      secrets: { max_count: o.maxKeys ?? DEFAULTS.maxKeys, max_bytes: 4096 },
      max_agents: o.maxAgents ?? DEFAULTS.maxAgents,
      max_sandboxes: o.maxSandboxes ?? DEFAULTS.maxSandboxes,
    };
  }
  const g = existing;
  const keptServices = o.replaceServices ? [] : (g.mcp_urls ?? []);
  return {
    ...g,
    cells: union(g.cells ?? [], [o.cell]),
    credentials: union(g.credentials ?? [], o.credential ? [o.credential] : (g.credentials?.length ? [] : [DEFAULTS.credential])),
    mcp_urls: union([mine], keptServices, services),
    secrets: { max_count: o.maxKeys ?? g.secrets?.max_count ?? DEFAULTS.maxKeys, max_bytes: g.secrets?.max_bytes ?? 4096 },
    max_agents: o.maxAgents ?? g.max_agents ?? DEFAULTS.maxAgents,
    max_sandboxes: o.maxSandboxes ?? g.max_sandboxes ?? DEFAULTS.maxSandboxes,
  };
}

/** One admin call to nest; its JSON answer, or an Error with nest's message (never the token). */
async function admin(fetchFn, nest, token, method, path, body) {
  const res = await fetchFn(`${nest}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    // not JSON: a proxy's page
  }
  if (!res.ok) throw new Error(`nest answered ${res.status} to ${method} ${path}: ${data?.error?.message ?? text.slice(0, 200)}`);
  return data;
}

/** Put `value` in the Worker's secret `name` (`wrangler secret put`, the value on stdin, never in argv). */
function wranglerPut(spawnFn, cwd, name, value) {
  return new Promise((resolve, reject) => {
    const child = spawnFn("npx", ["wrangler", "secret", "put", name], { cwd, stdio: ["pipe", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`wrangler secret put ${name} exited ${code}`))));
    child.stdin.end(value);
  });
}

/**
 * Run it. `io` carries what the outside world is: argv, env, wrangler.jsonc's text, fetch, spawn and where
 * output goes, so tests drive it whole.
 */
export async function run(io) {
  const o = parseArgs(io.argv);
  if (o.help) {
    io.err(USAGE);
    return 0;
  }
  const vars = wranglerVars(io.wranglerText ?? "");
  o.nest = baseUrl(o.nest ?? vars.NEST_CONTROL_PLANE ?? "", "--nest");
  o.bot = baseUrl(o.bot ?? vars.PUBLIC_BASE_URL ?? "", "--bot");
  o.cell = o.cell ?? vars.NEST_CELL;
  if (!o.cell || !/^[a-z][a-z0-9-]{0,30}$/.test(o.cell)) throw new Error(`--cell is missing or not a cell name: ${o.cell ?? "(none)"}`);
  if (/\.example\.(com|dev)$|example\.workers\.dev$/.test(new URL(o.nest).hostname) || /example\.workers\.dev$/.test(new URL(o.bot).hostname)) {
    throw new Error("wrangler.jsonc still has the example URLs: set NEST_CONTROL_PLANE and PUBLIC_BASE_URL there, or pass --nest and --bot");
  }
  const token = io.env.NEST_ADMIN_TOKEN;
  if (!token && !o.dryRun) throw new Error("set NEST_ADMIN_TOKEN to the operator's admin token (it's read from the environment only)");

  const listed = token ? (await admin(io.fetch, o.nest, token, "GET", "/v1/admin/clients")).clients ?? [] : [];
  const existing = listed.find((c) => c.name === CLIENT_NAME && !c.deleted && c.phase !== "reserved");
  const held = listed.find((c) => c.name === CLIENT_NAME && c.deleted);
  if (!existing && held) throw new Error(`the name ${CLIENT_NAME} is held after a delete until ${new Date(held.name_free_ms ?? Date.now()).toISOString()}; try again then`);
  const grant = grantFor(o, existing?.grant);

  if (o.dryRun) {
    io.err(existing ? `Would update ${existing.client}'s grant (PATCH /v1/admin/clients/${existing.client}):` : `Would create the ${CLIENT_NAME} client (POST /v1/admin/clients):`);
    io.err(JSON.stringify(existing ? { grant } : { name: CLIENT_NAME, grant }, null, 2));
    if (existing && o.rotate) io.err(`Would rotate its token (POST /v1/admin/clients/${existing.client}/rotate).`);
    return 0;
  }

  let newToken = null;
  if (existing) {
    await admin(io.fetch, o.nest, token, "PATCH", `/v1/admin/clients/${existing.client}`, { grant });
    io.err(`Updated ${CLIENT_NAME} (${existing.client}): services ${grant.mcp_urls.join(", ")}; up to ${grant.max_agents} agents, ${grant.max_sandboxes} sandboxes, ${grant.secrets.max_count} keys.`);
    if (o.rotate) newToken = (await admin(io.fetch, o.nest, token, "POST", `/v1/admin/clients/${existing.client}/rotate`)).token;
  } else {
    const made = await admin(io.fetch, o.nest, token, "POST", "/v1/admin/clients", { name: CLIENT_NAME, grant });
    io.err(`Created ${CLIENT_NAME} (${made.client}): services ${grant.mcp_urls.join(", ")}; up to ${grant.max_agents} agents, ${grant.max_sandboxes} sandboxes, ${grant.secrets.max_count} keys.`);
    newToken = made.token;
  }
  if (newToken === null) {
    io.err("Its token is unchanged (--rotate gives it a new one).");
    return 0;
  }
  if (typeof newToken !== "string" || !newToken) throw new Error("nest's answer held no token");
  // Under GitHub Actions, masked before anything could show it.
  if (io.env.GITHUB_ACTIONS === "true") io.out(`::add-mask::${newToken}`);
  if (o.toWrangler) {
    await wranglerPut(io.spawn, io.cwd, "NEST_CLIENT_TOKEN", newToken);
    io.err("Its token is in the Worker's NEST_CLIENT_TOKEN secret.");
  } else {
    io.err("Its token follows, once (nest won't show it again). Put it in the Worker with: npx wrangler secret put NEST_CLIENT_TOKEN");
    io.out(newToken);
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  let wranglerText = "";
  try {
    wranglerText = readFileSync(join(root, "wrangler.jsonc"), "utf8");
  } catch {
    // flags only
  }
  run({
    argv: process.argv.slice(2), env: process.env, wranglerText, fetch: globalThis.fetch, spawn: nodeSpawn, cwd: root,
    out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`),
  }).then((code) => process.exit(code), (e) => {
    process.stderr.write(`nest-client: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
