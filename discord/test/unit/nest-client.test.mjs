// scripts/nest-client.mjs, driven whole: a fake nest (its admin client routes, as nest answers them) and a
// fake `wrangler secret put`, so each path's requests and where the token goes are what's checked.

import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { CLIENT_NAME, grantFor, parseArgs, run, serviceUrl, wranglerVars } from "../../scripts/nest-client.mjs";

const WRANGLER = `{
  // nest's base URL
  "vars": {
    "NEST_CONTROL_PLANE": "https://nest.test", // trailing comment
    "NEST_CELL": "use1",
    /* block */ "PUBLIC_BASE_URL": "https://bot.test/",
    "QUOTED": "a // not a comment",
  },
}`;

/** A fake nest holding `clients`, recording every request. */
function fakeNest(clients = []) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname, body, auth: init.headers.authorization });
    const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (init.headers.authorization !== "Bearer admin-secret") return json({ error: { message: "unauthorized" } }, 401);
    if (init.method === "GET" && u.pathname === "/v1/admin/clients") return json({ clients });
    if (init.method === "POST" && u.pathname === "/v1/admin/clients") return json({ client: "cli_new", name: body.name, grant: body.grant, token: "nest_cli_new_tok" }, 201);
    let m = /^\/v1\/admin\/clients\/(cli_\w+)$/.exec(u.pathname);
    if (init.method === "PATCH" && m) return json({ client: m[1], grant: body.grant });
    m = /^\/v1\/admin\/clients\/(cli_\w+)\/rotate$/.exec(u.pathname);
    if (init.method === "POST" && m) return json({ client: m[1], token: "nest_cli_rotated_tok" });
    return json({ error: { message: "no such route" } }, 404);
  };
  return { calls, fetch };
}

/** A fake spawn of `npx wrangler secret put`: what it was run with, and what it read on stdin. */
function fakeSpawn(code = 0) {
  const runs = [];
  const spawn = (cmd, args) => {
    const child = new EventEmitter();
    const r = { cmd, args, stdin: "" };
    runs.push(r);
    child.stdin = { end: (v) => { r.stdin = v; setTimeout(() => child.emit("close", code), 0); } };
    return child;
  };
  return { runs, spawn };
}

async function go(argv, { clients = [], env = { NEST_ADMIN_TOKEN: "admin-secret" }, wranglerText = WRANGLER, spawnCode = 0 } = {}) {
  const nest = fakeNest(clients);
  const sp = fakeSpawn(spawnCode);
  const out = [];
  const err = [];
  const code = await run({ argv, env, wranglerText, fetch: nest.fetch, spawn: sp.spawn, cwd: "/bot", out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, calls: nest.calls, runs: sp.runs, out, err: err.join("\n") };
}

describe("nest-client", () => {
  it("reads wrangler.jsonc's vars through comments and trailing commas", () => {
    expect(wranglerVars(WRANGLER)).toEqual({ NEST_CONTROL_PLANE: "https://nest.test", NEST_CELL: "use1", PUBLIC_BASE_URL: "https://bot.test/", QUOTED: "a // not a comment" });
    expect(wranglerVars("not json")).toEqual({});
  });

  it("creates the client with the bot's MCP URL and the services, and prints only the token on stdout", async () => {
    const r = await go(["--service", "https://mcp.linear.app/", "--service", "https://mcp.notion.com/mcp"]);
    expect(r.code).toBe(0);
    const create = r.calls.find((c) => c.method === "POST");
    expect(create.path).toBe("/v1/admin/clients");
    expect(create.body).toEqual({
      name: CLIENT_NAME,
      grant: {
        cells: ["use1"], credentials: ["claude_oauth_token"],
        mcp_urls: ["https://bot.test/mcp", "https://mcp.linear.app/", "https://mcp.notion.com/mcp"],
        secrets: { max_count: 20, max_bytes: 4096 }, max_agents: 50, max_sandboxes: 10,
      },
    });
    expect(r.out).toEqual(["nest_cli_new_tok"]);
    expect(r.err).not.toContain("nest_cli_new_tok");
    expect(r.err).not.toContain("admin-secret");
  });

  it("puts a new token in the Worker's secret with --to-wrangler, on stdin, never in argv or the output", async () => {
    const r = await go(["--to-wrangler"]);
    expect(r.runs).toEqual([{ cmd: "npx", args: ["wrangler", "secret", "put", "NEST_CLIENT_TOKEN"], stdin: "nest_cli_new_tok" }]);
    expect(r.out).toEqual([]);
    expect(r.err).not.toContain("nest_cli_new_tok");
    await expect(go(["--to-wrangler"], { spawnCode: 1 })).rejects.toThrow("exited 1");
  });

  it("updates an existing client's grant, keeping its services and limits, and leaves its token alone", async () => {
    const existing = {
      client: "cli_old", name: CLIENT_NAME, phase: "live",
      grant: { cells: ["use1"], credentials: ["claude_oauth_token"], mcp_urls: ["https://bot.test/mcp", "https://mcp.sentry.dev/"], secrets: { max_count: 5, max_bytes: 4096 }, inject_hosts: [], egress_hosts: [], max_agents: 7, max_sandboxes: 3 },
    };
    const r = await go(["--service", "https://mcp.linear.app/", "--max-agents", "12"], { clients: [existing] });
    const patch = r.calls.find((c) => c.method === "PATCH");
    expect(patch.path).toBe("/v1/admin/clients/cli_old");
    expect(patch.body.grant).toEqual({ ...existing.grant, mcp_urls: ["https://bot.test/mcp", "https://mcp.sentry.dev/", "https://mcp.linear.app/"], max_agents: 12 });
    expect(r.calls.some((c) => c.path.endsWith("/rotate"))).toBe(false);
    expect(r.out).toEqual([]);
    expect(r.err).toContain("unchanged");
  });

  it("replaces the services with --replace-services, and rotates the token with --rotate", async () => {
    const existing = { client: "cli_old", name: CLIENT_NAME, phase: "live", grant: { cells: ["use1"], credentials: ["claude_oauth_token"], mcp_urls: ["https://old.test/"], secrets: { max_count: 1, max_bytes: 4096 }, max_agents: 1, max_sandboxes: 1 } };
    const r = await go(["--service", "https://new.test/", "--replace-services", "--rotate"], { clients: [existing] });
    expect(r.calls.find((c) => c.method === "PATCH").body.grant.mcp_urls).toEqual(["https://bot.test/mcp", "https://new.test/"]);
    expect(r.calls.at(-1)).toMatchObject({ method: "POST", path: "/v1/admin/clients/cli_old/rotate" });
    expect(r.out).toEqual(["nest_cli_rotated_tok"]);
  });

  it("with --dry-run sends nothing that changes nest, and needs no admin token", async () => {
    const r = await go(["--dry-run"], { env: {} });
    expect(r.calls).toEqual([]);
    expect(r.err).toContain('"name": "discord"');
  });

  it("refuses: no admin token, the example URLs, a non-https service, an unknown flag, and says why", async () => {
    await expect(go([], { env: {} })).rejects.toThrow("NEST_ADMIN_TOKEN");
    await expect(go([], { wranglerText: `{"vars": {"NEST_CONTROL_PLANE": "https://nest.example.com", "NEST_CELL": "use1", "PUBLIC_BASE_URL": "https://nest-discord.example.workers.dev"}}` })).rejects.toThrow("example URLs");
    expect(() => serviceUrl("http://mcp.x.test/")).toThrow("https");
    expect(() => serviceUrl("https://mcp.x.test/?k=1")).toThrow("query");
    expect(() => parseArgs(["--nope"])).toThrow("unknown option");
    expect(() => parseArgs(["--max-agents", "many"])).toThrow("whole number");
    // A name held after a delete.
    await expect(go([], { clients: [{ client: "cli_x", name: CLIENT_NAME, deleted: true, name_free_ms: 0 }] })).rejects.toThrow("held after a delete");
    // nest's own refusal comes through with its message, never the token.
    await expect(go([], { env: { NEST_ADMIN_TOKEN: "wrong" } })).rejects.toThrow(/401.*unauthorized/);
  });

  it("a new grant's defaults: flags win, the credential can be named", () => {
    const g = grantFor({ bot: "https://b.test", cell: "c1", services: [], credential: "claude_oauth_token:bot", maxKeys: 0 }, undefined);
    expect(g).toMatchObject({ credentials: ["claude_oauth_token:bot"], secrets: { max_count: 0 }, mcp_urls: ["https://b.test/mcp"] });
  });
});
