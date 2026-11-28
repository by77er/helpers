// A server's own templates through the dashboard's API and the slash command: each save a version written to
// nest, spawns from a version (with its ask rules), agents that show they're behind and are updated or
// respawned, deletion, a connection's removal, and versions leaving nest once nothing needs them.

import { env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { directory, guild } from "../../src/env";
import { APP_ID, BOT, callsTo, channel, command, install, interact, member, reset, signIn, state } from "./fakes";

beforeAll(install);
beforeEach(reset);

let seq = 7000;

async function world() {
  const n = ++seq;
  const g = String(n * 10 + 1);
  state.botGuilds.add(g);
  const general = channel(g, `${g}1`, "general").id;
  const user = { user: { id: `u${n}`, username: `alice${n}`, global_name: "Alice", avatar: null }, guilds: [{ id: g, name: "Workshop", icon: null, owner: true, permissions: "0" }] };
  await directory(env).forgetBotGuilds();
  const cookie = await signIn(`t${n}`, user);
  return { g, general, cookie, user };
}

const get = (path: string, cookie: string) => SELF.fetch(`${BOT}${path}`, { headers: { cookie } });
const send = (method: string, path: string, cookie: string, body?: unknown) =>
  SELF.fetch(`${BOT}${path}`, { method, headers: { cookie, "content-type": "application/json", origin: BOT }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

const until = <T>(fn: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> =>
  vi.waitFor(async () => {
    const v = await fn();
    if (!v) throw new Error("not yet");
    return v;
  }, { timeout: 5000, interval: 20 });

type Agent = { name: string; state: string; template: string; template_title: string; template_version: number | null; template_latest: number | null; template_change: string | null };
type Tpl = { id: string; kind: string; title: string; version: number | null; agents?: number; behind?: number; spec: { connections: { entry: string; ask: boolean }[] } };
const view = async (g: string, cookie: string) => (await (await get(`/api/guilds/${g}`, cookie)).json()) as { agents: Agent[]; templates: Tpl[] };

async function connect(g: string, cookie: string, name: string, kind: "oauth" | "key") {
  const res = await send("POST", `/api/guilds/${g}/connections`, cookie, { name, url: `https://mcp.${name.toLowerCase()}.test/mcp`, kind, ...(kind === "key" ? { key: "k" } : {}), mode: "allow" });
  expect(res.status).toBe(201);
  return ((await res.json()) as { entry: string }).entry;
}

const SPEC = {
  title: "Support desk", description: "Answers questions from the docs.", instructions: "Answer customer questions in #support.",
  model: "sonnet", web: true, tasks: false, timers: true, sandbox: false,
};

describe("a server's own templates", () => {
  it("writes each version to nest, and spawns from it with an ask rule for each connection it asks about", async () => {
    const { g, general, cookie } = await world();
    const linear = await connect(g, cookie, "Linear", "oauth");
    const search = await connect(g, cookie, "Search", "key");
    const res = await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [{ entry: search, ask: false }, { entry: linear, ask: true }] });
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.json()).toEqual({ id: "support-desk", version: 1 });

    const tpl = state.catalog.templates.get(`discord/g${g}-support-desk-v1`);
    // The server's order for connections, whatever order they were sent in.
    expect(tpl.capabilities).toEqual(["nest", "timers", "discord/discord", `discord/${linear}`, `discord/${search}`]);
    expect(tpl.launch.model).toBe("sonnet");
    expect(tpl.launch.builtin_tools).toEqual(["WebSearch", "WebFetch"]);
    expect(tpl.launch.system_prompt.text).toContain("set a timer with timer_set");
    expect(tpl.launch.system_prompt.text.endsWith("\nAnswer customer questions in #support.")).toBe(true);
    expect(tpl.hands).toBe("forbidden");
    expect((await view(g, cookie)).templates.find((t) => t.id === "support-desk")).toMatchObject({ kind: "server", title: "Support desk", version: 1, agents: 0 });

    expect((await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Helper", channel_id: general })).status).toBe(202);
    const live = await until(async () => (await view(g, cookie)).agents.find((a) => a.state === "live"));
    expect(live).toMatchObject({ template: "support-desk", template_title: "Support desk", template_version: 1, template_latest: 1, template_change: "same" });
    const create = callsTo("POST", "/v1/agents").find((c) => c.body.labels.guild === g)!;
    expect(create.body.template).toBe(`discord/g${g}-support-desk-v1`);
    expect(create.body.overrides).toEqual({ rules: [{ pattern: `discord-${linear}_*`, decision: "ask", reason: expect.any(String) }] });
    const intro = callsTo("POST", /\/v1\/agents\/[^/]+\/inbox/).find((c) => c.body.request_id?.startsWith("intro:"))!;
    expect(intro.body.text).toContain("as Helper, a support desk agent");
  });

  it("makes a version per change, shows agents that are behind, updates instructions by message, and respawns for the rest", async () => {
    const { g, general, cookie } = await world();
    const path = `/api/guilds/${g}/templates`;
    await send("POST", path, cookie, { ...SPEC, connections: [] });
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Helper", channel_id: general, instructions: "Be brief." });
    const first = await until(async () => (await guild(env, g).list(g)).find((a) => a.state === "live"));
    const rolesMade = callsTo("POST", `/api/v10/guilds/${g}/roles`).length;

    // The same spec again makes no version.
    expect(await (await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, connections: [] })).json()).toEqual({ id: "support-desk", version: 1 });
    // New instructions alone: an update by message.
    expect(await (await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, instructions: "Answer in #support and #help.", connections: [] })).json()).toEqual({ id: "support-desk", version: 2 });
    expect((await view(g, cookie)).agents[0]).toMatchObject({ template_version: 1, template_latest: 2, template_change: "instructions" });
    expect((await view(g, cookie)).templates.find((t) => t.id === "support-desk")).toMatchObject({ agents: 1, behind: 1 });
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/update`, cookie)).status).toBe(200);
    const note = await until(() => callsTo("POST", `/v1/agents/${first.agent_id}/inbox`).find((c) => c.body.request_id === `tpl:${first.spawn_key}:2`));
    expect(note.body.text).toContain("Answer in #support and #help.");
    expect((await view(g, cookie)).agents[0]).toMatchObject({ template_version: 2, template_change: "same" });

    // Another model: only a respawn moves an agent to it.
    expect(await (await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, model: "opus", instructions: "Answer in #support and #help.", connections: [] })).json()).toEqual({ id: "support-desk", version: 3 });
    expect((await view(g, cookie)).agents[0]!.template_change).toBe("respawn");
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/update`, cookie)).status).toBe(400);
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/respawn`, cookie)).status).toBe(202);
    const second = await until(async () => (await guild(env, g).list(g)).find((a) => a.state === "live" && a.agent_id !== first.agent_id));
    expect(second).toMatchObject({ name: "Helper", template_version: 3, role_id: first.role_id, instructions: "Be brief." });
    await until(() => callsTo("POST", `/v1/agents/${first.agent_id}/stop`)[0]);
    expect(callsTo("POST", "/v1/agents").filter((c) => c.body.labels.guild === g).at(-1)!.body.template).toBe(`discord/g${g}-support-desk-v3`);
    // Same name, same role: no role made or deleted.
    expect(callsTo("POST", `/api/v10/guilds/${g}/roles`)).toHaveLength(rolesMade);
    expect(callsTo("DELETE", new RegExp(`^/api/v10/guilds/${g}/roles/`))).toHaveLength(0);
    const intro = await until(() => callsTo("POST", `/v1/agents/${second.agent_id}/inbox`).find((c) => c.body.request_id?.startsWith("intro:")));
    expect(intro.body.text).toContain("respawned you from your template's latest version");
    expect(intro.body.text).toContain("Be brief.");

    // Only the latest version stays in nest once no spawn needs the others.
    await until(() => !state.catalog.templates.has(`discord/g${g}-support-desk-v1`) && !state.catalog.templates.has(`discord/g${g}-support-desk-v2`));
    expect(state.catalog.templates.has(`discord/g${g}-support-desk-v3`)).toBe(true);
  });

  it("keeps a version in nest while a spawn from it still has to create its agent, even after a newer save", async () => {
    const { g, general, cookie } = await world();
    await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [] });
    // The client tries a 503 three times; then the spawn job waits (seconds) to try again.
    state.failCreates = 3;
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Helper", channel_id: general });
    await until(() => callsTo("POST", "/v1/agents").filter((c) => c.body.labels?.guild === g).length === 3);
    // v2 while the spawn from v1 waits to retry: cleaning up (which runs at once) must leave v1.
    await send("PUT", `/api/guilds/${g}/templates/support-desk`, cookie, { ...SPEC, instructions: "Newer.", connections: [] });
    await new Promise((r) => setTimeout(r, 500));
    expect(state.catalog.templates.has(`discord/g${g}-support-desk-v1`)).toBe(true);
    const live = await until(async () => (await guild(env, g).list(g)).find((a) => a.state === "live"));
    expect(live.template_version).toBe(1);
    await until(() => !state.catalog.templates.has(`discord/g${g}-support-desk-v1`));
  });

  it("refuses what isn't a template, and never takes a prebuilt's id", async () => {
    const { g, cookie } = await world();
    const path = `/api/guilds/${g}/templates`;
    expect((await send("POST", path, cookie, { ...SPEC, model: "gpt" })).status).toBe(400);
    expect((await send("POST", path, cookie, { ...SPEC, title: "" })).status).toBe(400);
    expect((await send("POST", path, cookie, { ...SPEC, instructions: "x".repeat(4001) })).status).toBe(400);
    expect((await send("POST", path, cookie, { ...SPEC, connections: [{ entry: "cnope123", ask: false }] })).status).toBe(400);
    expect((await send("PUT", `${path}/nope`, cookie, SPEC)).status).toBe(400);
    expect(await (await send("POST", path, cookie, { ...SPEC, title: "Assistant" })).json()).toEqual({ id: "assistant-2", version: 1 });
    expect(await (await send("POST", path, cookie, { ...SPEC, title: "Assistant!" })).json()).toEqual({ id: "assistant-3", version: 1 });
  });

  it("deletes a template: nothing new spawns from it, its agents keep running, and its versions leave nest", async () => {
    const { g, general, cookie } = await world();
    await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [] });
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Helper", channel_id: general });
    await until(async () => (await guild(env, g).list(g)).find((a) => a.state === "live"));
    expect((await send("DELETE", `/api/guilds/${g}/templates/support-desk`, cookie)).status).toBe(200);
    const v = await view(g, cookie);
    expect(v.templates.some((t) => t.id === "support-desk")).toBe(false);
    expect(v.agents[0]).toMatchObject({ state: "live", template_title: "Support desk" });
    expect((await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Other", channel_id: general })).status).toBe(400);
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/respawn`, cookie)).status).toBe(400);
    await until(() => !state.catalog.templates.has(`discord/g${g}-support-desk-v1`));
  });

  it("takes a removed connection out of every template that uses it before the capability goes", async () => {
    const { g, cookie } = await world();
    const linear = await connect(g, cookie, "Linear", "oauth");
    await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [{ entry: linear, ask: true }] });
    const res = await send("DELETE", `/api/guilds/${g}/connections/${linear}`, cookie);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(state.catalog.capabilities.has(`discord/${linear}`)).toBe(false);
    expect(state.catalog.templates.has(`discord/g${g}-support-desk-v1`)).toBe(false);
    expect(state.catalog.templates.get(`discord/g${g}-support-desk-v2`).capabilities).not.toContain(`discord/${linear}`);
    expect((await view(g, cookie)).templates.find((t) => t.id === "support-desk")).toMatchObject({ version: 2, spec: { connections: [] } });
  });

  it("offers the server's templates in /agent spawn, and spawns from one by its name", async () => {
    const { g, general, cookie } = await world();
    await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [] });
    const complete = async (value: string) => {
      const r = await interact({
        type: 4, id: "i", token: "t", application_id: APP_ID, guild_id: g, channel_id: general, member: member("7", "alice", "32"),
        data: { name: "agent", options: [{ type: 1, name: "spawn", options: [{ name: "template", type: 3, value, focused: true }] }] },
      });
      return ((await r.json()) as { data: { choices: { name: string; value: string }[] } }).data.choices;
    };
    expect((await complete("")).map((c) => c.value)).toEqual(["assistant", "researcher", "scribe", "engineer", "support-desk"]);
    expect(await complete("sup")).toEqual([{ name: "Support desk: Answers questions from the docs.", value: "support-desk" }]);
    expect((await command(g, general, member("7", "alice", "32"), "spawn", { template: "Support desk", name: "Desk" })).status).toBe(200);
    await until(async () => (await guild(env, g).list(g)).find((a) => a.name === "Desk" && a.state === "live" && a.template === "support-desk"));
  });
});
