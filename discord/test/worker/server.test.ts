// The tools beyond posting, end to end: shaping the server (/mcp/server: channels and threads, only public ones, and
// only those agents made may change) and bringing in agents (/mcp/agents: spawning, always allowed; templates an
// agent proposes, made only once someone with Manage Server approves).

import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { guild } from "../../src/env";
import { runInDurableObject } from "cloudflare:test";
import { APP_ID, BOT, callsTo, channel, command, identity, install, interact, mcp, member, reset, state } from "./fakes";

beforeAll(install);
beforeEach(reset);

let guildSeq = 5000;
const ADMIN = member("7", "alice", "32");
const BOB = member("8", "bob");

function fresh() {
  const g = String(++guildSeq);
  const general = channel(g, `${g}1`, "general");
  const secret = channel(g, `${g}2`, "secret", { hidden: true });
  return { g, general: general.id, secret: secret.id };
}

const until = <T>(fn: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> =>
  vi.waitFor(async () => {
    const v = await fn();
    if (!v) throw new Error("not yet");
    return v;
  }, { timeout: 5000, interval: 20 });

async function spawn(g: string, chan: string, name: string, template = "assistant", who = ADMIN) {
  const res = await command(g, chan, who, "spawn", { template, name });
  expect(res.status).toBe(200);
  return until(async () => (await guild(env, g).list(g)).find((a) => a.name === name && a.state === "live"));
}

type ToolAnswer = { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } };

/** Calls `tool` on the bot's server at `path` as the agent `name` of guild `g`. */
function as(g: string, row: { agent_id: string | null }, name: string, path: "/mcp" | "/mcp/server" | "/mcp/agents") {
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const token = await identity({ sub: row.agent_id, labels: { app: "discord", guild: g, name }, aud: `${BOT}${path}` });
    const res = await mcp(token, "tools/call", { name: tool, arguments: args, _meta: { "nest/call": `${tool}-${Math.random()}` } }, path);
    expect(res.status).toBe(200);
    return (await res.json()) as ToolAnswer;
  };
}

const webhookPosts = () => callsTo("POST", /^\/api\/v10\/webhooks\/\d+\/[^/]+$/);
const notes = (agent: string) => callsTo("POST", `/v1/agents/${agent}/inbox`).map((c) => c.body.text as string);

describe("the tool servers", () => {
  it("lists each set at its own URL, takes only a token for that URL, and calls only its own tools", async () => {
    const list = async (path: string) =>
      ((await (await mcp(await identity({ sub: "nest:connector", aud: `${BOT}${path}` }), "tools/list", {}, path)).json()) as { result: { tools: { name: string; annotations: any }[] } }).result.tools;
    const server = await list("/mcp/server");
    expect(server.map((t) => t.name)).toEqual(["create_channel", "create_thread", "list_threads", "edit_channel", "delete_channel"]);
    expect(server.find((t) => t.name === "delete_channel")!.annotations.destructiveHint).toBe(true);
    expect((await list("/mcp/agents")).map((t) => t.name)).toEqual(["list_templates", "spawn_agent", "end_agent", "create_template"]);
    // A token nest signed for /mcp isn't one for /mcp/server: an agent reaches a set only through its capability.
    expect((await mcp(await identity({ sub: "nest:connector" }), "tools/list", {}, "/mcp/server")).status).toBe(401);

    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const wrong = await as(g, row, "Scout", "/mcp")("spawn_agent", { template: "assistant", name: "Echo" });
    expect(wrong.result.isError).toBe(true);
    expect(wrong.result.content[0]!.text).toBe("no tool spawn_agent");
    expect((await guild(env, g).list(g)).map((a) => a.name)).toEqual(["Scout"]);
  });
});

describe("shaping the server", () => {
  it("makes public channels, in a public category only, and changes and deletes only what agents made", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    const open = channel(g, `${g}4`, "Projects", { type: 4 });
    const closed = channel(g, `${g}5`, "Staff", { type: 4, hidden: true });

    const made = await call("create_channel", { name: "Launch Plan", topic: "the launch", category_id: open.id });
    expect(made.result.isError).toBeUndefined();
    const id = made.result.structuredContent.channel_id as string;
    expect(made.result.structuredContent).toMatchObject({ name: "launch-plan", kind: "text", mention: `<#${id}>` });
    const post = callsTo("POST", `/api/v10/guilds/${g}/channels`)[0]!;
    // No overwrites of its own: it's as public as its category.
    expect(post.body).toEqual({ name: "Launch Plan", type: 0, topic: "the launch", parent_id: open.id });
    expect(post.headers.get("x-audit-log-reason")).toBe(encodeURIComponent("made by agent Scout"));

    const hidden = await call("create_channel", { name: "x", category_id: closed.id });
    expect(hidden.result.content[0]!.text).toMatch(/category isn't public/);
    expect((await call("create_channel", { name: "x", category_id: general })).result.content[0]!.text).toMatch(/isn't a category/);
    const cat = await call("create_channel", { name: "Agents", kind: "category" });
    expect(cat.result.structuredContent).toMatchObject({ kind: "category" });
    expect(state.channels.get(cat.result.structuredContent.channel_id)!.type).toBe(4);

    // Its own: renamed, moved out of the category, slowed down.
    const edited = await call("edit_channel", { channel_id: id, name: "launch", category_id: null, slowmode_s: 30 });
    expect(edited.result.isError).toBeUndefined();
    expect(callsTo("PATCH", `/api/v10/channels/${id}`)[0]!.body).toEqual({ name: "launch", parent_id: null, rate_limit_per_user: 30 });
    expect((await call("edit_channel", { channel_id: id, archived: true })).result.content[0]!.text).toBe("only a thread is archived");
    expect((await call("edit_channel", { channel_id: id })).result.content[0]!.text).toMatch(/^nothing to change/);

    // Not a person's channel.
    const theirs = await call("edit_channel", { channel_id: general, name: "mine" });
    expect(theirs.result.content[0]!.text).toMatch(/only channels and threads that agents made/);
    expect((await call("delete_channel", { channel_id: general, name: "general" })).result.isError).toBe(true);
    expect(state.channels.has(general)).toBe(true);

    // Once an admin makes it private, it's theirs.
    state.channels.get(id)!.permission_overwrites = [{ id: g, type: 0, allow: "0", deny: String(1 << 10) }];
    await guild(env, g).forgetChannel(g, id, false);
    expect((await call("delete_channel", { channel_id: id, name: "launch" })).result.content[0]!.text).toMatch(/isn't public any more/);
    state.channels.get(id)!.permission_overwrites = [];
    await guild(env, g).forgetChannel(g, id, false);

    // Named, so the approval shows which channel; the wrong name is refused.
    expect((await call("delete_channel", { channel_id: id, name: "general" })).result.content[0]!.text).toBe("that channel is called launch, not general");
    const gone = await call("delete_channel", { channel_id: id, name: "#Launch" });
    expect(gone.result.structuredContent).toEqual({ ok: true, deleted: id });
    expect(state.channels.has(id)).toBe(false);
    // Forgotten: nothing more to change.
    expect((await call("edit_channel", { channel_id: id, name: "again" })).result.content[0]!.text).toMatch(/agents made/);
  });

  it("starts public threads with a first message as the agent, forum posts through the forum's webhook, and lists them", async () => {
    const { g, general, secret } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    const forum = channel(g, `${g}6`, "ideas", { type: 15 });

    const t = await call("create_thread", { channel_id: general, name: "Launch prep", content: "Let's plan here.", auto_archive_minutes: 4320 });
    expect(t.result.isError).toBeUndefined();
    const thread = t.result.structuredContent.thread_id as string;
    expect(callsTo("POST", `/api/v10/channels/${general}/threads`)[0]!.body).toEqual({ name: "Launch prep", type: 11, auto_archive_duration: 4320 });
    // Its first message: posted as the agent, through the channel's webhook, into the thread.
    const first = webhookPosts().find((c) => c.url.searchParams.get("thread_id") === thread)!;
    expect(first.body).toMatchObject({ content: "Let's plan here.", username: "Scout" });

    const post = await call("create_thread", { channel_id: forum.id, name: "Dark mode", content: "Should we?" });
    expect(post.result.isError).toBeUndefined();
    const forumThread = post.result.structuredContent.thread_id as string;
    expect(state.channels.get(forumThread)).toMatchObject({ parent_id: forum.id, name: "Dark mode" });
    expect(webhookPosts().at(-1)!.body).toMatchObject({ thread_name: "Dark mode", content: "Should we?", username: "Scout" });
    // The post's first message is the agent's own: it may edit it.
    const edit = await as(g, row, "Scout", "/mcp")("edit_message", { channel_id: forumThread, message_id: post.result.structuredContent.message_ids[0], content: "Should we? (poll below)" });
    expect(edit.result.isError).toBeUndefined();
    expect((await call("create_thread", { channel_id: forum.id, name: "empty" })).result.content[0]!.text).toMatch(/needs content/);

    // Never in a channel it may not reach.
    expect((await call("create_thread", { channel_id: secret, name: "psst" })).result.content[0]!.text).toMatch(/isn't public/);

    // A person's thread is listed but not the agents' to change; their own they archive and lock.
    channel(g, `${g}7`, "bob's thread", { type: 11, parent: general });
    const listed = await as(g, row, "Scout", "/mcp/server")("list_threads", { channel_id: general });
    expect(listed.result.structuredContent.threads).toEqual([
      { id: thread, name: "Launch prep", channel_id: general, agent_made: true },
      { id: `${g}7`, name: "bob's thread", channel_id: general, agent_made: false },
    ]);
    expect((await call("edit_channel", { channel_id: `${g}7`, archived: true })).result.isError).toBe(true);
    const archived = await call("edit_channel", { channel_id: thread, archived: true, locked: true });
    expect(archived.result.isError).toBeUndefined();
    expect(state.channels.get(thread)!.thread_metadata).toMatchObject({ archived: true, locked: true });
    // A lock is a moderator's: agents don't undo it.
    expect((await call("edit_channel", { channel_id: thread, locked: false })).result.content[0]!.text).toBe("only a moderator unlocks a thread");
    expect((await call("edit_channel", { channel_id: thread, archived: false })).result.content[0]!.text).toMatch(/locked: only a moderator brings it back/);
    expect(state.channels.get(thread)!.thread_metadata).toMatchObject({ archived: true, locked: true });
    expect((await call("edit_channel", { channel_id: thread, topic: "x" })).result.content[0]!.text).toMatch(/only a text or forum channel has a topic/);
  });

  it("says which permission the bot lacks", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    state.refuseManage = true;
    const r = await as(g, row, "Scout", "/mcp/server")("create_channel", { name: "x" });
    expect(r.result.content[0]!.text).toMatch(/Manage Channels/);
    expect((await as(g, row, "Scout", "/mcp/server")("create_thread", { channel_id: general, name: "x" })).result.content[0]!.text).toMatch(/Create Public Threads/);
  });
});

describe("bringing in agents", () => {
  it("lets an agent spawn another (for its own spawner), tells it when it's live, and end only those it spawned", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    const quill = await spawn(g, general, "Quill");
    const call = as(g, scout, "Scout", "/mcp/agents");

    const list = await call("list_templates");
    expect(list.result.structuredContent.templates.map((t: { id: string }) => t.id)).toEqual(["assistant", "researcher", "scribe", "engineer"]);
    expect(list.result.structuredContent).toMatchObject({ agents: 2, max_agents: 10 });

    const r = await call("spawn_agent", { template: "Researcher", name: "Finder", instructions: "Find launch venues." });
    expect(r.result.structuredContent).toMatchObject({ ok: true, name: "Finder", state: "spawning" });
    const finder = await until(async () => (await guild(env, g).list(g)).find((a) => a.name === "Finder" && a.state === "live"));
    expect(finder).toMatchObject({ template: "researcher", spawned_by: "Scout", created_by: "7", created_by_name: "alice", reply_channel: general });
    const intro = await until(() => notes(finder.agent_id!)[0]);
    expect(intro).toContain("Scout, another agent here, spawned you in #general, on behalf of alice (<@7>), with these instructions:\nFind launch venues.");
    const live = await until(() => notes(scout.agent_id!).find((t) => t.startsWith("Finder, the researcher agent you spawned, is live")));
    expect(live).toContain(`<@&${finder.role_id}>`);

    // Refused the way /agent spawn refuses.
    expect((await call("spawn_agent", { template: "assistant", name: "Finder" })).result.content[0]!.text).toMatch(/already an agent called Finder/);
    expect((await call("spawn_agent", { template: "nope", name: "Other" })).result.content[0]!.text).toMatch(/no agent template called nope/);

    // Only its spawner ends it.
    const byQuill = await as(g, quill, "Quill", "/mcp/agents")("end_agent", { name: "Finder" });
    expect(byQuill.result.content[0]!.text).toMatch(/only agents you spawned/);
    expect((await call("end_agent", { name: "Quill" })).result.isError).toBe(true);
    const ended = await call("end_agent", { name: "finder" });
    expect(ended.result.structuredContent).toEqual({ ok: true, ending: "Finder" });
    await until(() => state.agents.get(finder.agent_id!)?.ended);
    expect(callsTo("POST", `/v1/agents/${finder.agent_id}/stop`)[0]!.body.reason).toBe("ended from Discord by agent Scout");
  });

  it("posts a proposed template for approval, makes it only when someone with Manage Server approves, and tells the agent", async () => {
    const { g, general } = fresh();
    // Spawned by bob, who has no Manage Server: he answers its asks, not its proposals.
    const scout = await spawn(g, general, "Scout", "assistant", BOB);
    const call = as(g, scout, "Scout", "/mcp/agents");
    const long = await call("create_template", { name: "Venue scout", instructions: "x".repeat(1401) });
    expect(long.result.content[0]!.text).toMatch(/1-1,400 characters/);

    const r = await call("create_template", { name: "Venue scout", description: "Finds venues.", instructions: "Find and compare event venues.", model: "haiku", effort: "high", sandbox: true });
    expect(r.result.structuredContent).toMatchObject({ pending: true });
    const proposal = r.result.structuredContent.proposal as string;
    // Nothing is made yet.
    expect(await guild(env, g).templates(g)).toEqual([]);
    expect((await call("create_template", { name: "venue Scout", instructions: "again" })).result.content[0]!.text).toMatch(/already waiting for approval/);

    const post = await until(() => webhookPosts().find((c) => c.body.content?.includes("proposes a new template")));
    expect(post.body.content).toContain("**Scout** proposes a new template, **Venue scout**: Finds venues.");
    expect(post.body.content).toContain("Model: haiku · Effort: high · Tools: Discord, web, task list, timers, own sandbox");
    expect(post.body.content).toContain("Find and compare event venues.");
    // From the app: it pings nobody, and the agent can't edit it.
    expect(post.body.allowed_mentions).toEqual({ parse: [] });
    const buttons = post.body.components[0].components as { custom_id: string }[];
    expect(buttons.map((b) => b.custom_id)).toEqual([`tpl:y:${proposal}`, `tpl:n:${proposal}`]);

    const click = (who: ReturnType<typeof member>, id: string) =>
      interact({ type: 3, id: "x", token: "tt", application_id: APP_ID, guild_id: g, channel_id: general, member: who, data: { custom_id: id }, message: { content: post.body.content } });
    // Its spawner isn't enough: making templates is the admins'.
    expect(scout.created_by).toBe(BOB.user.id);
    const bob = (await (await click(BOB, buttons[0]!.custom_id)).json()) as { type: number; data: { content: string } };
    expect(bob.data.content).toMatch(/only someone with Manage Server/);

    expect(((await (await click(ADMIN, buttons[0]!.custom_id)).json()) as { type: number }).type).toBe(6);
    const tpl = await until(async () => (await guild(env, g).templates(g))[0]);
    expect(tpl).toMatchObject({ id: "venue-scout", version: 1, created_by: "Scout, approved by alice" });
    // One message, buttons and all, even at the longest.
    expect(tpl.spec).toEqual({ title: "Venue scout", description: "Finds venues.", instructions: "Find and compare event venues.", model: "haiku", effort: "high", web: true, tasks: true, timers: true, sandbox: true, connections: [] });
    expect(state.catalog.templates.has(`discord/g${g}-venue-scout-v1`)).toBe(true);
    const edit = await until(() => callsTo("PATCH", /\/webhooks\/100\/tt\/messages\/@original$/)[0]);
    expect(edit.body.content).toContain("✅ Approved by <@7>: spawn from **Venue scout** (`venue-scout`)");
    expect(edit.body.components).toEqual([]);
    await until(() => notes(scout.agent_id!).find((t) => t.includes('alice approved the template you proposed, "Venue scout" (id venue-scout)')));
    // Answered once.
    const again = (await (await click(ADMIN, buttons[1]!.custom_id)).json()) as { data: { content: string } };
    expect(again.data.content).toMatch(/already approved/);

    // Spawned from like any of the server's templates, by whoever has what it gives: Scout has no sandbox, an engineer does.
    expect((await call("spawn_agent", { template: "Venue scout", name: "Venues" })).result.content[0]!.text).toMatch(/gives a sandbox$/);
    const eng = await spawn(g, general, "Eng", "engineer");
    expect((await as(g, eng, "Eng", "/mcp/agents")("spawn_agent", { template: "Venue scout", name: "Venues" })).result.isError).toBeUndefined();
    await until(() => callsTo("POST", "/v1/agents").find((c) => c.body.template === `discord/g${g}-venue-scout-v1`));
  });

  it("fits the longest proposal in one message with its buttons", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "S".repeat(32));
    const r = await as(g, scout, "S".repeat(32), "/mcp/agents")("create_template", {
      name: "T".repeat(40), description: "D".repeat(120), instructions: "x".repeat(1400), model: "haiku", effort: "xhigh", web: true, tasks: true, timers: true, sandbox: true, server: true, spawning: true,
    });
    expect(r.result.isError).toBeUndefined();
    const post = await until(() => webhookPosts().find((c) => c.body.content?.includes("proposes a new template")));
    expect(post.body.content.length).toBeLessThanOrEqual(2000);
    expect(post.body.components).toHaveLength(1);
  });

  it("finishes an approval cut off by a restart or a nest outage, once, and frees a decision whose job a rollback dropped", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    const call = as(g, scout, "Scout", "/mcp/agents");
    const click = (id: string, token: string) => interact({ type: 3, id: "x", token, application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: id }, message: { content: "proposal" } });
    const db = <T>(fn: (sql: SqlStorage) => T) => runInDurableObject(guild(env, g), (_o, st) => fn(st.storage.sql));

    // nest is down for the first write: the job tries again instead of ending the proposal.
    const a = (await call("create_template", { name: "Alpha", instructions: "a" })).result.structuredContent.proposal as string;
    state.failTemplatePuts = 4; // more than the nest client tries in one call (ATTEMPTS in src/nest.ts)
    await click(`tpl:y:${a}`, "ta");
    await until(() => notes(scout.agent_id!).find((t) => t.includes('approved the template you proposed, "Alpha" (id alpha)')));
    expect(callsTo("PUT", `/v1/catalog/templates/discord/g${g}-alpha-v1`).length).toBe(5);

    // A retry after the save but before the proposal was marked finds the template its reserved id names.
    const b = (await call("create_template", { name: "Beta", instructions: "b" })).result.structuredContent.proposal as string;
    expect("id" in (await guild(env, g).saveTemplate(g, null, { title: "Beta", instructions: "b" }, null, { id: "7", username: "alice" }))).toBe(true);
    await db((sql) => sql.exec("UPDATE proposals SET template_id = 'beta' WHERE id = ?", b));
    await click(`tpl:y:${b}`, "tb");
    await until(() => notes(scout.agent_id!).find((t) => t.includes('"Beta" (id beta)')));
    expect((await guild(env, g).templates(g)).map((t) => t.id).sort()).toEqual(["alpha", "beta"]);

    // A decision whose job is gone (a rollback dropped it) can be answered again.
    const c = (await call("create_template", { name: "Gamma", instructions: "c" })).result.structuredContent.proposal as string;
    await db((sql) => sql.exec("UPDATE proposals SET state = 'deciding' WHERE id = ?", c));
    expect(((await (await click(`tpl:n:${c}`, "tc")).json()) as { type: number }).type).toBe(6);
    await until(() => notes(scout.agent_id!).find((t) => t.includes('denied the template you proposed, "Gamma"')));
  });

  it("lets an agent spawn only templates that give no more than it has", async () => {
    const { g, general } = fresh();
    // A server template with spawning but no sandbox, web or channel tools.
    const saved = await guild(env, g).saveTemplate(g, null, { title: "Planner", instructions: "Plan.", tasks: true, spawning: true }, null, { id: "7", username: "alice" });
    expect("id" in saved).toBe(true);
    const planner = await spawn(g, general, "Plan", "planner");
    const call = as(g, planner, "Plan", "/mcp/agents");
    const r = await call("spawn_agent", { template: "engineer", name: "Builder" });
    expect(r.result.content[0]!.text).toBe("you may spawn only agents with no more than you have, and that template gives web search, a sandbox, the channel tools");
    expect((await guild(env, g).list(g)).map((a) => a.name)).toEqual(["Plan"]);
    // Its own template, or a lesser one, is fine.
    await guild(env, g).saveTemplate(g, null, { title: "Note taker", instructions: "Notes." }, null, { id: "7", username: "alice" });
    expect((await call("spawn_agent", { template: "Note taker", name: "Notes" })).result.isError).toBeUndefined();
    expect((await call("spawn_agent", { template: "planner", name: "Plan two" })).result.isError).toBeUndefined();
  });

  it("forgets who spawned an agent once its spawner is gone for good, so a newcomer with that name can't end it", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    await as(g, scout, "Scout", "/mcp/agents")("spawn_agent", { template: "assistant", name: "Helper" });
    await until(async () => (await guild(env, g).list(g)).find((a) => a.name === "Helper" && a.state === "live"));
    await command(g, general, ADMIN, "end", { name: "Scout" });
    await until(async () => (await guild(env, g).list(g)).find((a) => a.name === "Helper" && a.spawned_by === null));
    const newcomer = await spawn(g, general, "Scout");
    expect((await as(g, newcomer, "Scout", "/mcp/agents")("end_agent", { name: "Helper" })).result.content[0]!.text).toMatch(/only agents you spawned/);
  });

  it("tells the agent a denial, and a name taken before the approval", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    const call = as(g, scout, "Scout", "/mcp/agents");
    const a = (await call("create_template", { name: "Alpha", instructions: "a" })).result.structuredContent.proposal as string;
    const b = (await call("create_template", { name: "Beta", instructions: "b" })).result.structuredContent.proposal as string;
    const click = (id: string, token: string) => interact({ type: 3, id: "x", token, application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: id }, message: { content: "proposal" } });

    await click(`tpl:n:${a}`, "ta");
    await until(() => notes(scout.agent_id!).find((t) => t === 'alice denied the template you proposed, "Alpha".'));
    expect((await until(() => callsTo("PATCH", /\/webhooks\/100\/ta\/messages\/@original$/)[0])).body.content).toContain("🚫 Denied by <@7>");

    // Someone saved a "Beta" on the dashboard meanwhile.
    expect("id" in (await guild(env, g).saveTemplate(g, null, { title: "beta", instructions: "theirs" }, null, { id: "7", username: "alice" }))).toBe(true);
    await click(`tpl:y:${b}`, "tb");
    await until(() => notes(scout.agent_id!).find((t) => t.includes("couldn't be added: there's already a template called Beta here")));
    expect((await guild(env, g).templates(g)).map((t) => t.spec.instructions)).toEqual(["theirs"]);
  });
});
