// A server's own templates through the dashboard's API and the slash command: each save a version written to
// nest, spawns from a version (with its ask rules), agents that show they're behind and are updated or
// respawned, deletion, a connection's removal, and versions leaving nest once nothing needs them.

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { directory, guild } from "../../src/env";
import { APP_ID, BOT, callsTo, channel, command, install, interact, member, nestEvent, reset, signIn, state } from "./fakes";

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

/** No cleanup job waits or runs in the guild's outbox. */
const gcDone = (g: string) =>
  runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'gc_templates'").one().n === 0);

type Agent = { name: string; state: string; template: string; template_title: string; template_version: number | null; template_latest: number | null; template_change: string | null; app_behind: boolean };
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
    expect(await (await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, connections: [], base_version: 1 })).json()).toEqual({ id: "support-desk", version: 1 });
    // New instructions alone: an update by message.
    expect(await (await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, instructions: "Answer in #support and #help.", connections: [], base_version: 1 })).json()).toEqual({ id: "support-desk", version: 2 });
    expect((await view(g, cookie)).agents[0]).toMatchObject({ template_version: 1, template_latest: 2, template_change: "instructions" });
    expect((await view(g, cookie)).templates.find((t) => t.id === "support-desk")).toMatchObject({ agents: 1, behind: 1 });
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/update`, cookie)).status).toBe(200);
    const note = await until(() => callsTo("POST", `/v1/agents/${first.agent_id}/inbox`).find((c) => c.body.request_id === `tpl:${first.spawn_key}:2`));
    expect(note.body.text).toContain("Answer in #support and #help.");
    expect((await view(g, cookie)).agents[0]).toMatchObject({ template_version: 2, template_change: "same" });

    // Another model: only a respawn moves an agent to it.
    expect(await (await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, model: "opus", instructions: "Answer in #support and #help.", connections: [], base_version: 2 })).json()).toEqual({ id: "support-desk", version: 3 });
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

  it("shows agents an app update left behind, and a respawn catches them up", async () => {
    const { g, general, cookie } = await world();
    await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [] });
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Helper", channel_id: general });
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "scribe", name: "Notes", channel_id: general });
    const live = () => until(async () => {
      const agents = (await view(g, cookie)).agents;
      return agents.length === 2 && agents.every((a) => a.state === "live") && agents;
    });
    // Spawned by this code: current.
    expect((await live()).map((a) => a.app_behind)).toEqual([false, false]);
    // New instructions by message don't make it behind (its template's versions track those).
    await send("PUT", `/api/guilds/${g}/templates/support-desk`, cookie, { ...SPEC, instructions: "Answer in #help.", connections: [], base_version: 1 });
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/update`, cookie)).status).toBe(200);
    expect((await view(g, cookie)).agents.find((a) => a.name === "Helper")!.app_behind).toBe(false);
    // One spawned by an older app, and one from before the fingerprint was recorded.
    await runInDurableObject(guild(env, g), (_o, st) => {
      st.storage.sql.exec("UPDATE agents SET spawn_fingerprint = 'older' WHERE name = 'Helper'");
      st.storage.sql.exec("UPDATE agents SET spawn_fingerprint = NULL WHERE name = 'Notes'");
    });
    expect((await view(g, cookie)).agents.map((a) => a.app_behind)).toEqual([true, true]);
    // A respawn records the current app.
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/respawn`, cookie)).status).toBe(202);
    await until(async () => (await view(g, cookie)).agents.find((a) => a.name === "Helper" && a.state === "live" && !a.app_behind));
    expect((await view(g, cookie)).agents.find((a) => a.name === "Notes")!.app_behind).toBe(true);
    // The operator respawns every agent left behind: listed first (a dry run changes nothing), then respawned and told why.
    const admin = (q: string) => SELF.fetch(`${BOT}/admin/respawn${q}`, { method: "POST", headers: { authorization: "Bearer admin-token" } }).then((r) => r.json() as Promise<{ dry_run: boolean; respawned: Record<string, { name: string; why: string }[]> }>);
    expect((await SELF.fetch(`${BOT}/admin/respawn`, { method: "POST" })).status).toBe(401);
    expect((await admin("?dry_run=1")).respawned[g]).toEqual([{ name: "Notes", why: "app update" }]);
    expect((await view(g, cookie)).agents.find((a) => a.name === "Notes")!.app_behind).toBe(true);
    expect((await admin("")).respawned[g]).toEqual([{ name: "Notes", why: "app update" }]);
    await until(async () => (await view(g, cookie)).agents.find((a) => a.name === "Notes" && a.state === "live" && !a.app_behind));
    const intro = await until(() => callsTo("POST", /\/v1\/agents\/[^/]+\/inbox$/).find((c) => String(c.body.text ?? c.body.message ?? JSON.stringify(c.body)).includes("The app was updated, so you were respawned")));
    expect(intro).toBeDefined();
    expect((await admin("?dry_run=1")).respawned[g]).toBeUndefined();
  });

  it("keeps a version in nest while a spawn from it still has to create its agent, even after a newer save", async () => {
    const { g, general, cookie } = await world();
    await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [] });
    // The client tries a 503 three times; then the spawn job waits (seconds) to try again.
    state.failCreates = 3;
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Helper", channel_id: general });
    await until(() => callsTo("POST", "/v1/agents").filter((c) => c.body.labels?.guild === g).length === 3);
    // v2 while the spawn from v1 waits to retry: cleaning up (which runs at once) must leave v1.
    expect((await send("PUT", `/api/guilds/${g}/templates/support-desk`, cookie, { ...SPEC, instructions: "Newer.", connections: [], base_version: 1 })).status).toBe(200);
    // The cleanup ran (its job is done) and kept v1.
    await until(() => gcDone(g));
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
    expect((await send("PUT", `${path}/nope`, cookie, { ...SPEC, base_version: 1 })).status).toBe(400);
    // A prebuilt's name, or another template's, would make picking by name ambiguous.
    expect((await send("POST", path, cookie, { ...SPEC, title: "assistant" })).status).toBe(400);
    expect(await (await send("POST", path, cookie, { ...SPEC, title: "Assistant!" })).json()).toEqual({ id: "assistant-2", version: 1 });
    expect((await send("POST", path, cookie, { ...SPEC, title: "ASSISTANT!" })).status).toBe(400);
    expect(await (await send("POST", path, cookie, { ...SPEC, title: "Assistant?" })).json()).toEqual({ id: "assistant-3", version: 1 });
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

  it("refuses an edit from a version that's no longer the latest, or one that doesn't say which it edited", async () => {
    const { g, cookie } = await world();
    const path = `/api/guilds/${g}/templates`;
    await send("POST", path, cookie, { ...SPEC, connections: [] });
    expect((await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, instructions: "A." })).status).toBe(400);
    expect((await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, instructions: "A.", base_version: 1 })).status).toBe(200);
    // A second editor still on v1: their save would undo v2.
    const stale = await send("PUT", `${path}/support-desk`, cookie, { ...SPEC, instructions: "B.", base_version: 1 });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toContain("v2");
    expect((await view(g, cookie)).templates.find((t) => t.id === "support-desk")).toMatchObject({ version: 2 });
  });

  it("takes no inherited name for a prebuilt template", async () => {
    const { g, general, cookie } = await world();
    await connect(g, cookie, "Linear", "oauth");
    for (const t of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const r = (await (await command(g, general, member("7", "alice", "32"), "spawn", { template: t, name: `X${t.length}` })).json()) as { data: { content: string } };
      expect(r.data.content).toContain("no agent template called");
      expect((await send("POST", `/api/guilds/${g}/agents`, cookie, { template: t, name: "Y", channel_id: general })).status).toBe(400);
    }
    expect([...state.catalog.templates.keys()].filter((k) => k.startsWith(`discord/g${g}-`))).toEqual([]);
  });

  it("keeps /agent list inside Discord's 2,000 characters with a full server", async () => {
    const { g, general, cookie } = await world();
    for (let i = 0; i < 25; i++) {
      const r = await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, title: `A rather long template name ${String(i).padStart(2, "0")}x`, description: "d".repeat(120), connections: [] });
      expect(r.status).toBe(201);
    }
    expect((await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, title: "One too many", connections: [] })).status).toBe(400);
    const r = (await (await command(g, general, member("7", "alice", "32"), "list")).json()) as { data: { content: string } };
    expect(r.data.content.length).toBeLessThanOrEqual(2000);
    expect(r.data.content).toContain("`assistant`");
  });

  it("routes replies to a respawned agent's earlier messages to it", async () => {
    const { g, general, cookie } = await world();
    await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [] });
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Helper", channel_id: general });
    const first = await until(async () => (await guild(env, g).list(g)).find((a) => a.state === "live"));
    await guild(env, g).onMessage(g, { id: `${g}m1`, channel_id: general, guild_id: g, author: { id: "8", username: "bob" }, content: "hi", mention_roles: [first.role_id!], attachments: [] } as never);
    expect((await nestEvent({ id: `${g}e1`, type: "agent.turn_completed", agent: first.agent_id, turn: "t1", text: "Hello." })).status).toBe(200);
    const post = await until(() => callsTo("POST", /^\/api\/v10\/webhooks\/\d+\/[^/]+$/).find((c) => c.body.content === "Hello." && c.url.searchParams.get("wait")));
    const hookId = /webhooks\/(\d+)\//.exec(post.url.pathname)![1]!;
    const said = await until(() => runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec<{ message_id: string }>("SELECT message_id FROM posted").toArray()[0]?.message_id));
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/respawn`, cookie)).status).toBe(202);
    const second = await until(async () => (await guild(env, g).list(g)).find((a) => a.state === "live" && a.agent_id !== first.agent_id));
    const reply = { id: `${g}m2`, channel_id: general, guild_id: g, author: { id: "8", username: "bob" }, content: "and?", mention_roles: [], attachments: [],
      referenced_message: { id: said, channel_id: general, webhook_id: hookId, author: { id: hookId, username: "Helper" }, content: "Hello.", mention_roles: [], attachments: [] } };
    expect(await guild(env, g).onMessage(g, reply as never)).toBe(1);
    await until(() => callsTo("POST", `/v1/agents/${second.agent_id}/inbox`).find((c) => c.body.request_id === `msg:${g}m2`));
  });

  it("says in the channel when a respawn fails, and offers no respawn once its template is deleted", async () => {
    const { g, general, cookie } = await world();
    await send("POST", `/api/guilds/${g}/templates`, cookie, { ...SPEC, connections: [] });
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Helper", channel_id: general });
    const first = await until(async () => (await guild(env, g).list(g)).find((a) => a.state === "live"));
    await guild(env, g).onMessage(g, { id: `${g}m1`, channel_id: general, guild_id: g, author: { id: "8", username: "bob" }, content: "hi", mention_roles: [first.role_id!], attachments: [] } as never);
    state.refuseCreates = "max_agents reached";
    expect((await send("POST", `/api/guilds/${g}/agents/Helper/respawn`, cookie)).status).toBe(202);
    const notice = await until(() => callsTo("POST", /^\/api\/v10\/webhooks\//).find((c) => typeof c.body.content === "string" && c.body.content.startsWith("*Couldn't respawn Helper")));
    expect(notice.body).toMatchObject({ username: "Helper", allowed_mentions: { parse: [] } });
    expect(notice.body.content).toContain("max_agents reached");
    state.refuseCreates = null;

    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "support-desk", name: "Desk", channel_id: general });
    await until(async () => (await guild(env, g).list(g)).find((a) => a.name === "Desk" && a.state === "live"));
    expect((await send("DELETE", `/api/guilds/${g}/templates/support-desk`, cookie)).status).toBe(200);
    expect((await view(g, cookie)).agents.find((a) => a.name === "Desk")).toMatchObject({ template_gone: true, template_latest: null });
  });
});
