// The tools beyond posting, end to end: managing the server (/mcp/server: channels, threads, permissions, roles,
// members, invites and events, as an administrator, with an admin's approval for what deletes or grants) and bringing
// in agents (/mcp/agents: spawning, always allowed; templates an agent proposes, made only once someone with Manage
// Server approves).

import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serverCapability } from "../../src/catalog";
import { guild } from "../../src/env";
import { runInDurableObject } from "cloudflare:test";
import { APP_ID, BOT, callsTo, channel, command, identity, install, interact, mcp, member, nestEvent, reset, state } from "./fakes";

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
    expect(server.map((t) => t.name)).toEqual([
      "create_channel", "create_thread", "list_threads", "edit_channel", "delete_channel", "set_permissions", "delete_message", "list_roles", "create_role", "edit_role",
      "set_role_permissions", "delete_role", "get_member", "set_member_roles", "moderate_member", "create_invite", "list_events", "create_event", "edit_event", "cancel_event",
    ]);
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

describe("managing the server", () => {
  it("makes channels of every kind anywhere, changes and deletes any channel, and names what it deletes", async () => {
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
    expect(post.body).toEqual({ name: "Launch Plan", type: 0, topic: "the launch", parent_id: open.id });
    expect(post.headers.get("x-audit-log-reason")).toBe(encodeURIComponent("made by agent Scout"));

    // An administrator's: a private category too, and voice and announcement channels.
    expect((await call("create_channel", { name: "x", category_id: closed.id })).result.isError).toBeUndefined();
    expect((await call("create_channel", { name: "x", category_id: general })).result.content[0]!.text).toMatch(/isn't a category/);
    expect((await call("create_channel", { name: "Lounge", kind: "voice", topic: "chat" })).result.content[0]!.text).toBe("a voice channel has no topic");
    const voice = await call("create_channel", { name: "Lounge", kind: "voice" });
    expect(state.channels.get(voice.result.structuredContent.channel_id)!.type).toBe(2);
    const cat = await call("create_channel", { name: "Agents", kind: "category" });
    expect(state.channels.get(cat.result.structuredContent.channel_id)!.type).toBe(4);

    const edited = await call("edit_channel", { channel_id: id, name: "launch", category_id: null, slowmode_s: 30, nsfw: false });
    expect(edited.result.isError).toBeUndefined();
    expect(callsTo("PATCH", `/api/v10/channels/${id}`)[0]!.body).toEqual({ name: "launch", parent_id: null, rate_limit_per_user: 30, nsfw: false });
    expect((await call("edit_channel", { channel_id: id, archived: true })).result.content[0]!.text).toBe("only a thread is archived");
    expect((await call("edit_channel", { channel_id: id })).result.content[0]!.text).toMatch(/^nothing to change/);

    // A person's channel too, private or not.
    expect((await call("edit_channel", { channel_id: general, topic: "everything" })).result.isError).toBeUndefined();
    expect(state.channels.get(general)!.topic).toBe("everything");

    // Named, so the approval shows which channel; the wrong name is refused.
    expect((await call("delete_channel", { channel_id: id, name: "general" })).result.content[0]!.text).toBe("that channel is called launch, not general");
    const gone = await call("delete_channel", { channel_id: id, name: "#Launch" });
    expect(gone.result.structuredContent).toEqual({ ok: true, deleted: id });
    expect(state.channels.has(id)).toBe(false);
    expect((await call("edit_channel", { channel_id: id, name: "again" })).result.content[0]!.text).toBe("that isn't a channel of this server");
    // Another server's channel isn't this one's.
    channel("999", "9991", "elsewhere");
    expect((await call("delete_channel", { channel_id: "9991", name: "elsewhere" })).result.content[0]!.text).toBe("that isn't a channel of this server");
  });

  it("starts public threads with a first message as the agent, forum posts through the forum's webhook, and lists and manages them", async () => {
    const { g, general, secret } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    const forum = channel(g, `${g}6`, "ideas", { type: 15 });

    const t = await call("create_thread", { channel_id: general, name: "Launch prep", content: "Let's plan here.", auto_archive_minutes: 4320 });
    expect(t.result.isError).toBeUndefined();
    const thread = t.result.structuredContent.thread_id as string;
    expect(callsTo("POST", `/api/v10/channels/${general}/threads`)[0]!.body).toEqual({ name: "Launch prep", type: 11, auto_archive_duration: 4320 });
    const first = webhookPosts().find((c) => c.url.searchParams.get("thread_id") === thread)!;
    expect(first.body).toMatchObject({ content: "Let's plan here.", username: "Scout" });

    const post = await call("create_thread", { channel_id: forum.id, name: "Dark mode", content: "Should we?" });
    expect(post.result.isError).toBeUndefined();
    const forumThread = post.result.structuredContent.thread_id as string;
    expect(state.channels.get(forumThread)).toMatchObject({ parent_id: forum.id, name: "Dark mode" });
    expect(webhookPosts().at(-1)!.body).toMatchObject({ thread_name: "Dark mode", content: "Should we?", username: "Scout" });
    const edit = await as(g, row, "Scout", "/mcp")("edit_message", { channel_id: forumThread, message_id: post.result.structuredContent.message_ids[0], content: "Should we? (poll below)" });
    expect(edit.result.isError).toBeUndefined();
    expect((await call("create_thread", { channel_id: forum.id, name: "empty" })).result.content[0]!.text).toMatch(/needs content/);

    // It posts there as itself, so only where it may post: not a private channel it wasn't talked to in.
    expect((await call("create_thread", { channel_id: secret, name: "psst" })).result.content[0]!.text).toMatch(/isn't public/);

    channel(g, `${g}7`, "bob's thread", { type: 11, parent: general });
    const listed = await call("list_threads", { channel_id: general });
    expect(listed.result.structuredContent.threads).toEqual([
      { id: thread, name: "Launch prep", channel_id: general, agent_made: true },
      { id: `${g}7`, name: "bob's thread", channel_id: general, agent_made: false },
    ]);
    // Anyone's thread: archived, locked, unlocked and brought back.
    expect((await call("edit_channel", { channel_id: `${g}7`, archived: true, locked: true })).result.isError).toBeUndefined();
    expect(state.channels.get(`${g}7`)!.thread_metadata).toMatchObject({ archived: true, locked: true });
    expect((await call("edit_channel", { channel_id: `${g}7`, archived: false, locked: false })).result.isError).toBeUndefined();
    expect(state.channels.get(`${g}7`)!.thread_metadata).toMatchObject({ archived: false, locked: false });
    expect((await call("edit_channel", { channel_id: thread, topic: "x" })).result.content[0]!.text).toMatch(/only a text, announcement or forum channel has a topic/);
    expect((await call("set_permissions", { channel_id: thread, target_id: g, deny: ["view_channel"] })).result.content[0]!.text).toMatch(/a thread has its channel's permissions/);
  });

  it("sets who may see and do what in a channel, by permission name", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    const room = channel(g, `${g}8`, "planning");
    const team = (await call("create_role", { name: "Planners" })).result.structuredContent.role_id as string;

    const r = await call("set_permissions", { channel_id: room.id, target_id: g, deny: ["View_Channel"] });
    expect(r.result.structuredContent).toMatchObject({ ok: true, deny: ["view_channel"], allow: [], removed: false });
    await call("set_permissions", { channel_id: room.id, target_id: team, allow: ["view_channel", "send_messages"] });
    expect(state.channels.get(room.id)!.permission_overwrites).toEqual([
      { id: g, type: 0, allow: "0", deny: String(1 << 10) },
      { id: team, type: 0, allow: String((1 << 10) | (1 << 11)), deny: "0" },
    ]);
    // Private now: the agent's own tools treat it as such (its cache of the channel was dropped).
    expect((await as(g, row, "Scout", "/mcp")("read_messages", { channel_id: room.id })).result.content[0]!.text).toMatch(/isn't public/);
    await call("set_permissions", { channel_id: room.id, target_id: "123", target: "member", allow: ["view_channel"] });
    expect(state.channels.get(room.id)!.permission_overwrites!.at(-1)).toMatchObject({ id: "123", type: 1 });
    // Both empty: the overwrite goes.
    expect((await call("set_permissions", { channel_id: room.id, target_id: "123", target: "member" })).result.structuredContent).toMatchObject({ removed: true });
    expect(state.channels.get(room.id)!.permission_overwrites!.map((o) => o.id)).toEqual([g, team]);

    expect((await call("set_permissions", { channel_id: room.id, target_id: g, allow: ["fly"] })).result.content[0]!.text).toBe("there's no permission called fly");
    expect((await call("set_permissions", { channel_id: room.id, target_id: g, allow: ["speak"], deny: ["speak"] })).result.content[0]!.text).toMatch(/not both/);
    // An agent's role is the bot's to manage.
    expect((await call("set_permissions", { channel_id: room.id, target_id: row.role_id!, allow: ["view_channel"] })).result.content[0]!.text).toMatch(/an agent's role/);
  });

  it("manages roles and members, never an agent's role, @everyone or an integration's", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    state.roles.set(g, [...(state.roles.get(g) ?? []), { id: `${g}31`, name: "Server Booster", permissions: "0", managed: true, position: 9 }]);
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana", global_name: "Dana" }, nick: "D", roles: [], joined_at: "2026-01-02T00:00:00.000Z" });

    const made = await call("create_role", { name: "Events", color: "#ff8800", mentionable: true });
    const events = made.result.structuredContent.role_id as string;
    expect(made.result.structuredContent).toEqual({ role_id: events, name: "Events", mention: `<@&${events}>` });
    // No permissions of its own: those take set_role_permissions (and an admin's approval).
    expect(callsTo("POST", `/api/v10/guilds/${g}/roles`).at(-1)!.body).toEqual({ name: "Events", permissions: "0", color: 0xff8800, mentionable: true });
    expect((await call("edit_role", { role_id: events, name: "Event crew", hoist: true })).result.isError).toBeUndefined();
    expect((await call("set_role_permissions", { role_id: events, permissions: ["manage_events", "create_events"] })).result.structuredContent.permissions).toEqual(["manage_events", "create_events"]);

    const roles = (await call("list_roles")).result.structuredContent.roles as { id: string; name: string; permissions: string[]; agent?: string; managed?: boolean }[];
    expect(roles.find((r) => r.id === events)).toMatchObject({ name: "Event crew", color: "#ff8800", hoist: true, mentionable: true, permissions: ["manage_events", "create_events"] });
    expect(roles.find((r) => r.id === row.role_id)).toMatchObject({ agent: "Scout" });
    expect(roles.find((r) => r.id === `${g}31`)).toMatchObject({ managed: true });
    expect(roles.at(-1)).toMatchObject({ id: g, name: "@everyone" });

    expect((await call("edit_role", { role_id: row.role_id!, name: "mine" })).result.content[0]!.text).toMatch(/Scout is an agent's role|an agent's role/);
    expect((await call("delete_role", { role_id: g, name: "@everyone" })).result.content[0]!.text).toBe("that's @everyone: every member has it");
    expect((await call("set_member_roles", { user_id: "42", add: [g] })).result.content[0]!.text).toBe("that's @everyone: every member has it");
    expect((await call("set_member_roles", { user_id: "42", add: [`${g}31`] })).result.content[0]!.text).toMatch(/managed by an integration/);
    expect((await call("set_member_roles", { user_id: "42", add: [row.role_id] })).result.content[0]!.text).toMatch(/an agent's role/);

    expect((await call("set_member_roles", { user_id: "42", add: [events] })).result.structuredContent).toMatchObject({ ok: true, added: [events] });
    const dana = (await call("get_member", { user_id: "42" })).result.structuredContent;
    expect(dana).toMatchObject({ username: "dana", name: "Dana", nick: "D", mention: "<@42>", roles: [{ id: events, name: "Event crew" }] });
    expect((await call("set_member_roles", { user_id: "42", remove: [events] })).result.isError).toBeUndefined();
    expect(state.members.get(`${g}/42`)!.roles).toEqual([]);
    expect((await call("get_member", { user_id: "43" })).result.content[0]!.text).toBe("they aren't a member of this server");

    expect((await call("delete_role", { role_id: events, name: "Events" })).result.content[0]!.text).toBe("that role is called Event crew, not Events");
    expect((await call("delete_role", { role_id: events, name: "@event crew" })).result.structuredContent).toEqual({ ok: true, deleted: events });
  });

  it("moderates members, deletes messages, makes invites and schedules events", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });
    state.members.set(`${g}/43`, { user: { id: "43", username: "eve" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });

    const t = await call("moderate_member", { user_id: "42", action: "timeout", minutes: 10, reason: "spam" });
    expect(Date.parse(t.result.structuredContent.timed_out_until) - Date.now()).toBeGreaterThan(9 * 60_000);
    const patch = callsTo("PATCH", `/api/v10/guilds/${g}/members/42`)[0]!;
    expect(patch.headers.get("x-audit-log-reason")).toBe(encodeURIComponent("agent Scout: spam"));
    expect((await call("get_member", { user_id: "42" })).result.structuredContent.timed_out_until).toBe(t.result.structuredContent.timed_out_until);
    await call("moderate_member", { user_id: "42", action: "end_timeout", reason: "sorted" });
    expect(state.members.get(`${g}/42`)!.communication_disabled_until).toBeNull();
    expect((await call("moderate_member", { user_id: "42", action: "timeout", reason: "x" })).result.content[0]!.text).toMatch(/needs minutes/);
    await call("moderate_member", { user_id: "42", action: "kick", reason: "left the rules" });
    expect(state.members.has(`${g}/42`)).toBe(false);
    await call("moderate_member", { user_id: "43", action: "ban", delete_message_hours: 24, reason: "raid" });
    expect(callsTo("PUT", `/api/v10/guilds/${g}/bans/43`)[0]!.body).toEqual({ delete_message_seconds: 86400 });
    expect(state.bans.has(`${g}/43`)).toBe(true);
    await call("moderate_member", { user_id: "43", action: "unban", reason: "appeal" });
    expect((await call("moderate_member", { user_id: "43", action: "unban", reason: "again" })).result.content[0]!.text).toBe("they aren't banned");
    expect((await call("moderate_member", { user_id: APP_ID, action: "kick", reason: "x" })).result.content[0]!.text).toBe("that's the bot itself");

    state.messages.set(`${general}/77`, { id: "77", channel_id: general, content: "spam", author: { id: "42", username: "dana" } });
    expect((await call("delete_message", { channel_id: general, message_id: "77", reason: "spam" })).result.structuredContent).toEqual({ ok: true });
    expect(state.messages.has(`${general}/77`)).toBe(false);
    expect((await call("delete_message", { channel_id: general, message_id: "77" })).result.structuredContent).toMatchObject({ ok: true, note: "it was already gone" });

    const inv = (await call("create_invite", { channel_id: general, max_age_hours: 2, max_uses: 5 })).result.structuredContent;
    expect(inv.url).toMatch(/^https:\/\/discord\.gg\/inv\d+$/);
    expect(callsTo("POST", `/api/v10/channels/${general}/invites`)[0]!.body).toEqual({ max_age: 7200, max_uses: 5, unique: true });

    const lounge = channel(g, `${g}9`, "lounge", { type: 2 });
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const ev = (await call("create_event", { name: "Game night", start, channel_id: lounge.id, description: "Bring snacks" })).result.structuredContent;
    expect(ev).toMatchObject({ name: "Game night", start, url: `https://discord.com/events/${g}/${ev.event_id}` });
    expect(state.events.get(ev.event_id)).toMatchObject({ entity_type: 2, channel_id: lounge.id, privacy_level: 2, scheduled_start_time: start });
    expect((await call("create_event", { name: "Meetup", start, location: "The park" })).result.content[0]!.text).toBe("an event somewhere else needs an end");
    expect((await call("create_event", { name: "Meetup", start, channel_id: general })).result.content[0]!.text).toBe("an event's channel is a voice or stage channel");
    expect((await call("create_event", { name: "Meetup", start: "tomorrow at six", location: "x" })).result.content[0]!.text).toMatch(/ISO 8601/);
    expect((await call("create_event", { name: "Meetup", start: "2020-01-01T00:00:00Z", location: "x", end: "2020-01-01T01:00:00Z" })).result.content[0]!.text).toBe("start is in the past");
    const end = new Date(Date.now() + 90_000_000).toISOString();
    const meetup = (await call("create_event", { name: "Meetup", start, end, location: "The park" })).result.structuredContent;
    expect(state.events.get(meetup.event_id)).toMatchObject({ entity_type: 3, entity_metadata: { location: "The park" }, scheduled_end_time: end });
    expect((await call("edit_event", { event_id: meetup.event_id, name: "Picnic" })).result.isError).toBeUndefined();
    const listed = (await call("list_events")).result.structuredContent.events as { name: string; status: string }[];
    expect(listed.map((e) => [e.name, e.status])).toEqual([["Game night", "scheduled"], ["Picnic", "scheduled"]]);
    expect((await call("cancel_event", { event_id: meetup.event_id })).result.structuredContent).toEqual({ ok: true });
    expect(state.events.has(meetup.event_id)).toBe(false);
  });

  it("asks someone with Manage Server, not the agent's spawner, before a change that deletes or grants", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout", "assistant", BOB);
    const cap = serverCapability(BOT);
    expect(cap.rules!.map((r: { pattern: string }) => r.pattern).sort()).toEqual(
      ["cancel_event", "delete_channel", "delete_message", "delete_role", "moderate_member", "set_member_roles", "set_permissions", "set_role_permissions"].map((t) => `discord-server_${t}`),
    );
    const askFor = async (ask: string, e: Record<string, unknown>) => {
      await nestEvent({ id: `e-${ask}`, type: "agent.ask", agent: row.agent_id, ask, ...e });
      const post = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.[0]?.custom_id === `ask:y:${row.agent_id}:${ask}`));
      const click = (who: ReturnType<typeof member>) =>
        interact({ type: 3, id: "x", token: `t${ask}`, application_id: APP_ID, guild_id: g, channel_id: general, member: who, data: { custom_id: `ask:y:${row.agent_id}:${ask}` }, message: { content: post.body.content } });
      return { post, click };
    };
    // A server tool's: its spawner can't answer; an admin can.
    const kick = await askFor("ask_k", { question: "Allow kicking dana?", approval: { name: "discord-server_moderate_member", tool: "discord-server_moderate_member" } });
    expect(kick.post.body.content).toMatch(/Someone with Manage Server can answer\.$/);
    const byBob = (await (await kick.click(BOB)).json()) as { data: { content: string } };
    expect(byBob.data.content).toBe("only someone with Manage Server can answer this");
    expect(((await (await kick.click(ADMIN)).json()) as { type: number }).type).toBe(6);
    // From a nest that names no tool, the question says which.
    const del = await askFor("ask_d", { question: "Allow discord-server_delete_channel? (request c1)\n{}" });
    expect(((await (await del.click(BOB)).json()) as { data: { content: string } }).data.content).toBe("only someone with Manage Server can answer this");
    // Anything else (a connection's call) its spawner still answers.
    const conn = await askFor("ask_c", { question: "Allow discord-c1_send?", approval: { name: "discord-c1_send", tool: "discord-c1_send" } });
    expect(conn.post.body.content).toContain(`or <@${BOB.user.id}>, can answer`);
    expect(((await (await conn.click(BOB)).json()) as { type: number }).type).toBe(6);
  });

  it("says the bot needs Administrator when Discord refuses", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    state.refuseManage = true;
    const r = await as(g, row, "Scout", "/mcp/server")("create_channel", { name: "x" });
    expect(r.result.content[0]!.text).toMatch(/needs Administrator/);
    expect((await as(g, row, "Scout", "/mcp/server")("create_thread", { channel_id: general, name: "x" })).result.content[0]!.text).toMatch(/needs Administrator/);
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
