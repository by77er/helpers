// scripts/configure.mjs and scripts/provision.mjs, as the deploy workflow runs them: a fake wrangler (each
// command, what it read on stdin) and a fake nest and Worker behind fetch.

import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { configure } from "../../scripts/configure.mjs";
import { provision, services } from "../../scripts/provision.mjs";

const TEMPLATE = `{
  "vars": {
    // nest's base URL
    "NEST_CONTROL_PLANE": "https://nest.example.com",
    "NEST_CELL": "use1",
    "PUBLIC_BASE_URL": "https://nest-discord.example.workers.dev",
    "DISCORD_APPLICATION_ID": "000000000000000000"
  }
}`;
const ENV = { NEST_CONTROL_PLANE: "https://nest.test/", NEST_CELL: "use2", PUBLIC_BASE_URL: "https://bot.test", DISCORD_APPLICATION_ID: "1234567890" };

describe("configure", () => {
  it("writes each var into wrangler.jsonc, keeping its comments", () => {
    const out = configure(TEMPLATE, ENV);
    expect(out).toContain('"NEST_CONTROL_PLANE": "https://nest.test"');
    expect(out).toContain('"NEST_CELL": "use2"');
    expect(out).toContain('"PUBLIC_BASE_URL": "https://bot.test"');
    expect(out).toContain('"DISCORD_APPLICATION_ID": "1234567890"');
    expect(out).toContain("// nest's base URL");
  });

  it("keeps wrangler.jsonc's value for a var the environment leaves unset", () => {
    const committed = configure(TEMPLATE, ENV);
    expect(configure(committed, { DISCORD_APPLICATION_ID: "999999999" })).toContain('"NEST_CELL": "use2"');
    expect(configure(committed, {})).toBe(committed);
  });

  it("refuses a placeholder left in place, or a malformed var, and writes nothing", () => {
    expect(() => configure(TEMPLATE, { ...ENV, NEST_CONTROL_PLANE: "" })).toThrow("NEST_CONTROL_PLANE is still a placeholder");
    expect(() => configure(TEMPLATE, { ...ENV, DISCORD_APPLICATION_ID: "" })).toThrow("DISCORD_APPLICATION_ID is still a placeholder");
    expect(() => configure(TEMPLATE, { ...ENV, PUBLIC_BASE_URL: "http://bot.test" })).toThrow("PUBLIC_BASE_URL");
    expect(() => configure(TEMPLATE, { ...ENV, DISCORD_APPLICATION_ID: "abc" })).toThrow("DISCORD_APPLICATION_ID");
    expect(() => configure('{"vars": {}}', ENV)).toThrow("no NEST_CONTROL_PLANE");
  });
});

const SECRETS = { DISCORD_BOT_TOKEN: "bot-tok", DISCORD_PUBLIC_KEY: "ab".repeat(32), DISCORD_CLIENT_SECRET: "client-sec", ADMIN_TOKEN: "admin-tok", NEST_ADMIN_TOKEN: "nest-admin" };

/** A fake wrangler: `secret list` answers the Worker's secrets; every run records its args and stdin. */
function fakeWrangler(secretsHeld) {
  const runs = [];
  const spawn = (_cmd, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    const r = { args: args.slice(1), stdin: "" };
    runs.push(r);
    child.stdin = {
      end: (v) => {
        r.stdin = v;
        setTimeout(() => {
          if (r.args[0] === "secret" && r.args[1] === "list") child.stdout.emit("data", JSON.stringify(secretsHeld.map((name) => ({ name, type: "secret_text" }))));
          child.emit("close", 0);
        }, 0);
      },
    };
    return child;
  };
  return { runs, spawn };
}

/** A fake nest (its admin client routes) and the bot Worker's admin routes, with a Worker that warms up. */
function fakeHttp({ coldAnswers = 0 } = {}) {
  const calls = [];
  let cold = coldAnswers;
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url, init) => {
    const u = new URL(url);
    calls.push({ host: u.host, method: init.method, path: u.pathname, auth: init.headers.authorization });
    if (u.host === "nest.test") {
      if (u.pathname === "/v1/admin/clients" && init.method === "GET") return json({ clients: [] });
      if (u.pathname === "/v1/admin/clients" && init.method === "POST") return json({ client: "cli_new", token: "nest_cli_new_tok" }, 201);
    }
    if (u.host === "bot.test") {
      if (cold-- > 0) return json({}, 503);
      if (init.headers.authorization !== "Bearer admin-tok") return json({}, 401);
      if (u.pathname === "/admin/nest-webhook") return json({ webhook: "https://bot.test/hooks/nest", secret: "whsec_new" });
      if (u.pathname === "/admin/setup") return json({ catalog: { capabilities: ["discord/discord"], templates: ["discord/assistant"] }, commands: ["agent"], interactions: { set: true, endpoint: "https://bot.test/interactions" }, gateway: { enabled: true }, telegram: { webhook: "https://bot.test/hooks/telegram", set: true, bot: "@pins_bot" } });
    }
    return json({ error: { message: `no ${u.pathname}` } }, 404);
  };
  return { calls, fetch };
}

async function go({ env = SECRETS, held = [], coldAnswers = 0 } = {}) {
  const w = fakeWrangler(held);
  const h = fakeHttp({ coldAnswers });
  const out = [];
  const err = [];
  await provision({
    env, wranglerText: configure(TEMPLATE, ENV), fetch: h.fetch, spawn: w.spawn, cwd: "/bot", sleep: async () => undefined, attempts: 4, waitMs: 1,
    out: (s) => out.push(s), err: (s) => err.push(s),
  });
  return { runs: w.runs, calls: h.calls, out, err: err.join("\n") };
}

describe("provision", () => {
  it("first deploy: the Worker's secrets in one bulk write, the client made with its token into the Worker, the webhook registered, setup run", async () => {
    const r = await go({ env: { ...SECRETS, NEST_MCP_SERVICES: "https://mcp.linear.app/, https://mcp.notion.com/mcp", NEST_MAX_AGENTS: "20" }, coldAnswers: 2 });
    expect(r.runs.map((x) => x.args.slice(0, 3).join(" "))).toEqual(["secret bulk", "secret put NEST_CLIENT_TOKEN", "secret list --format", "secret put NEST_WEBHOOK_SECRET"]);
    expect(JSON.parse(r.runs[0].stdin)).toEqual({ DISCORD_BOT_TOKEN: "bot-tok", DISCORD_PUBLIC_KEY: "ab".repeat(32), DISCORD_CLIENT_SECRET: "client-sec", ADMIN_TOKEN: "admin-tok" });
    expect(r.runs[1].stdin).toBe("nest_cli_new_tok");
    expect(r.runs[3].stdin).toBe("whsec_new");
    const create = r.calls.find((c) => c.host === "nest.test" && c.method === "POST");
    expect(create.auth).toBe("Bearer nest-admin");
    expect(r.calls.filter((c) => c.path === "/admin/setup").at(-1)).toMatchObject({ auth: "Bearer admin-tok" });
    // Nothing secret reaches the output (no GitHub Actions here, so no masks either).
    const all = [...r.out, r.err].join("\n");
    for (const v of ["bot-tok", "client-sec", "admin-tok", "nest-admin", "nest_cli_new_tok", "whsec_new"]) expect(all).not.toContain(v);
    expect(r.err).toContain("Discord's interactions go to https://bot.test/interactions");
  });

  it("a Telegram bot's token goes in with the Worker's secrets, and setup says where its updates go", async () => {
    const r = await go({ env: { ...SECRETS, TELEGRAM_BOT_TOKEN: "123:tg-secret" } });
    expect(JSON.parse(r.runs[0].stdin)).toMatchObject({ TELEGRAM_BOT_TOKEN: "123:tg-secret" });
    expect(r.err).toContain("Telegram: @pins_bot sends its updates to https://bot.test/hooks/telegram");
    expect([...r.out, r.err].join("\n")).not.toContain("tg-secret");
  });

  it("later deploys keep nest's webhook secret, and under GitHub Actions mask what they make", async () => {
    const r = await go({ held: ["NEST_WEBHOOK_SECRET", "NEST_CLIENT_TOKEN"], env: { ...SECRETS, GITHUB_ACTIONS: "true" } });
    expect(r.calls.some((c) => c.path === "/admin/nest-webhook")).toBe(false);
    expect(r.runs.some((x) => x.args.includes("NEST_WEBHOOK_SECRET"))).toBe(false);
    expect(r.out).toEqual(["::add-mask::nest_cli_new_tok"]);
  });

  it("with the client's own token: it goes in with the Worker's secrets, and nest's admin routes are never called", async () => {
    const { NEST_ADMIN_TOKEN: _, ...rest } = SECRETS;
    const r = await go({ env: { ...rest, NEST_CLIENT_TOKEN: "nest_cli_given" } });
    expect(JSON.parse(r.runs[0].stdin).NEST_CLIENT_TOKEN).toBe("nest_cli_given");
    expect(r.calls.some((c) => c.host === "nest.test")).toBe(false);
    expect(r.calls.some((c) => c.path === "/admin/setup")).toBe(true);
  });

  it("with neither nest token: uses the client token the nest client workflow put in the Worker, or waits for it with a warning", async () => {
    const { NEST_ADMIN_TOKEN: _, ...rest } = SECRETS;
    const ready = await go({ env: rest, held: ["NEST_CLIENT_TOKEN"] });
    expect(ready.calls.some((c) => c.host === "nest.test")).toBe(false);
    expect(ready.calls.some((c) => c.path === "/admin/setup")).toBe(true);
    const waiting = await go({ env: { ...rest, GITHUB_ACTIONS: "true" }, held: [] });
    expect(waiting.out.join("\n")).toMatch(/^::warning::.*nest client \(discord\)/m);
    expect(waiting.calls.some((c) => c.host === "bot.test")).toBe(false);
  });

  it("refuses before touching anything when a secret is missing", async () => {
    const { ADMIN_TOKEN: __, ...noAdmin } = SECRETS;
    await expect(go({ env: noAdmin })).rejects.toThrow("ADMIN_TOKEN");
  });

  it("splits the services on spaces, commas and lines", () => {
    expect(services(" https://a.test/,https://b.test/\nhttps://c.test/ ")).toEqual(["https://a.test/", "https://b.test/", "https://c.test/"]);
    expect(services(undefined)).toEqual([]);
  });
});
