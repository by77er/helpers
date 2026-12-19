// The tools beyond posting, end to end: managing the server (/mcp/server: channels, threads, permissions, roles,
// members, invites and events, as an administrator; the bot holds what deletes or grants for an admin's approval) and bringing
// in agents (/mcp/agents: spawning, always allowed; templates an agent proposes, made only once someone with Manage
// Server approves).

import { env } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serverCapability } from "../../src/catalog";
import { guild } from "../../src/env";
import { withVerdict } from "../../src/guild";
import { runInDurableObject } from "cloudflare:test";
import { APP_ID, BOT, callsTo, channel, command, identity, install, interact, mcp, member, nestEvent, postedId, reset, state } from "./fakes";

beforeAll(install);
beforeEach(reset);

let guildSeq = 5000;
const ADMIN = member("7", "alice", "40"); // Administrator and Manage Server
const MANAGER = member("10", "mo", "32"); // Manage Server alone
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

/**
 * Answers the server change `answer` was held for, as `who` (Approve, or Deny): what Discord showed, and either the
 * refusal or the message's last word and what the agent was told.
 */
async function decide(g: string, chan: string, answer: ToolAnswer, who = ADMIN, approve = true) {
  expect(answer.result.structuredContent).toMatchObject({ pending: true });
  const id = answer.result.structuredContent.request as string;
  const post = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.[0]?.custom_id === `act:y:${id}`));
  expect(post.body.components[0].components.map((b: { custom_id: string }) => b.custom_id)).toEqual([`act:y:${id}`, `act:n:${id}`]);
  const token = `t${id}${Math.random().toString(36).slice(2, 8)}`;
  const res = await interact({
    type: 3, id: "x", token, application_id: APP_ID, guild_id: g, channel_id: chan, member: who, data: { custom_id: `act:${approve ? "y" : "n"}:${id}` }, message: { id: postedId.get(post.body), content: post.body.content, components: post.body.components },
  });
  const body = (await res.json()) as { type: number; data?: { content: string } };
  if (body.type !== 6) return { post, refused: body.data!.content, verdict: "", note: "" };
  const edit = await until(() => callsTo("PATCH", `/api/v10/webhooks/${APP_ID}/${token}/messages/@original`)[0]);
  const note = await until(() => callsTo("POST", /^\/v1\/agents\/[^/]+\/inbox$/).find((c) => c.body.request_id === `acted:${id}`));
  return { post, refused: "", verdict: edit.body.content as string, note: note.body.text as string };
}

/** What a change did, from the agent's message about it. */
const result = (note: string) => JSON.parse(note.split(" Result: ")[1]!);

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
    const { g, general, secret } = fresh();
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
    const inside = await call("create_channel", { name: "x", category_id: closed.id });
    // It starts with the category's permissions: private.
    expect(state.channels.get(inside.result.structuredContent.channel_id)!.permission_overwrites).toEqual(closed.permission_overwrites);
    expect((await call("create_channel", { name: "x", category_id: general })).result.content[0]!.text).toMatch(/isn't a category/);
    expect((await call("create_channel", { name: "Lounge", kind: "voice", topic: "chat" })).result.content[0]!.text).toBe("a voice channel has no topic");
    const voice = await call("create_channel", { name: "Lounge", kind: "voice" });
    expect(state.channels.get(voice.result.structuredContent.channel_id)!.type).toBe(2);
    const cat = await call("create_channel", { name: "Agents", kind: "category" });
    expect(state.channels.get(cat.result.structuredContent.channel_id)!.type).toBe(4);

    // One agents made: its name, topic and category at once; a moderator's settings wait for an admin even here.
    const edited = await call("edit_channel", { channel_id: id, name: "launch", category_id: null, topic: "go" });
    expect(edited.result.isError).toBeUndefined();
    expect(callsTo("PATCH", `/api/v10/channels/${id}`)[0]!.body).toEqual({ name: "launch", parent_id: null, topic: "go" });
    const slow = await decide(g, general, await call("edit_channel", { channel_id: id, slowmode_s: 30, nsfw: false }));
    expect(slow.post.body.content).toContain(`asks to change <#${id}>: rate_limit_per_user → \`30\`, nsfw → \`false\`.`);
    expect(callsTo("PATCH", `/api/v10/channels/${id}`)[1]!.body).toEqual({ rate_limit_per_user: 30, nsfw: false });
    expect((await call("edit_channel", { channel_id: id, archived: true })).result.content[0]!.text).toBe("only a thread is archived");
    expect((await call("edit_channel", { channel_id: id })).result.content[0]!.text).toMatch(/^nothing to change/);

    // A person's channel: every change waits for an admin.
    for (const change of [{ topic: "everything" }, { name: "rules" }, { slowmode_s: 0 }, { nsfw: false }]) {
      expect((await decide(g, general, await call("edit_channel", { channel_id: general, ...change }), ADMIN, false)).verdict).toMatch(/Denied/);
    }
    expect(state.channels.get(general)).toMatchObject({ name: "general" });
    expect(state.channels.get(general)!.topic).toBeUndefined();
    const held = await call("edit_channel", { channel_id: secret, topic: "shh" });
    expect(callsTo("PATCH", `/api/v10/channels/${secret}`)).toEqual([]);
    const ok = await decide(g, general, held);
    expect(ok.post.body.content).toBe(`🛡️ **Scout** asks to change the private channel <#${secret}>: topic → \`shh\`.\nAn administrator can approve it; they or <@7> can deny it.`);
    expect(ok.verdict).toMatch(/✅ Approved by <@7>: done$/);
    expect(state.channels.get(secret)!.topic).toBe("shh");

    // Named, so the agent means this one; a private channel's name isn't checked, so no answer tells it.
    expect((await call("delete_channel", { channel_id: id, name: "general" })).result.content[0]!.text).toBe("that channel is called launch, not general");
    expect((await call("delete_channel", { channel_id: secret, name: "a guess" })).result.structuredContent).toMatchObject({ pending: true });
    expect((await call("delete_channel", { channel_id: closed.id, name: "Staff" })).result.structuredContent).toMatchObject({ pending: true });
    await until(() => webhookPosts().find((c) => c.body.content?.includes(`asks to delete the category <#${closed.id}> (its channels stay, outside any category).`)));
    const asked = await call("delete_channel", { channel_id: id, name: "#Launch" });
    expect(state.channels.has(id)).toBe(true);
    const gone = await decide(g, general, asked);
    expect(gone.post.body.content).toContain(`asks to delete the channel <#${id}>, with its messages.`);
    expect(result(gone.note)).toEqual({ ok: true, deleted: id });
    expect(gone.note).toMatch(/^alice approved your delete_channel; it's done\./);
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
    // Anyone's public thread is archived at once; locking, unlocking and unarchiving are moderators' and wait.
    expect((await call("edit_channel", { channel_id: `${g}7`, archived: true, auto_archive_minutes: 60 })).result.isError).toBeUndefined();
    expect(state.channels.get(`${g}7`)!.thread_metadata).toMatchObject({ archived: true });
    await decide(g, general, await call("edit_channel", { channel_id: `${g}7`, locked: true }));
    expect(state.channels.get(`${g}7`)!.thread_metadata).toMatchObject({ archived: true, locked: true });
    const unlock = await call("edit_channel", { channel_id: `${g}7`, archived: false, locked: false });
    expect(state.channels.get(`${g}7`)!.thread_metadata).toMatchObject({ archived: true, locked: true });
    expect((await decide(g, general, unlock)).post.body.content).toContain(`asks to change <#${g}7>: archived → \`false\`, locked → \`false\`.`);
    expect(state.channels.get(`${g}7`)!.thread_metadata).toMatchObject({ archived: false, locked: false });
    // Even one agents made.
    for (const change of [{ locked: true }, { locked: false }, { archived: false }]) {
      expect((await call("edit_channel", { channel_id: thread, ...change })).result.structuredContent).toMatchObject({ pending: true });
    }
    expect((await call("edit_channel", { channel_id: thread, name: "Launch", archived: true })).result.isError).toBeUndefined();
    expect((await call("edit_channel", { channel_id: thread, topic: "x" })).result.content[0]!.text).toMatch(/only a text, announcement or forum channel has a topic/);
    expect((await call("set_permissions", { channel_id: thread, target_id: g, deny: ["view_channel"] })).result.content[0]!.text).toMatch(/a thread has its channel's permissions/);
  });

  it("sets who may see and do what in a channel, by permission name, once an admin approves", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    const room = channel(g, `${g}8`, "planning");
    const team = (await call("create_role", { name: "Planners" })).result.structuredContent.role_id as string;

    const asked = await call("set_permissions", { channel_id: room.id, target_id: g, deny: ["View_Channel"] });
    expect(state.channels.get(room.id)!.permission_overwrites).toEqual([]);
    const r = await decide(g, general, asked);
    expect(r.post.body.content).toContain(`asks to set what @everyone may do in <#${room.id}>: makes <#${room.id}> private. Now: nothing of its own. After: deny view_channel (the whole overwrite).`);
    expect(result(r.note)).toMatchObject({ ok: true, deny: ["view_channel"], allow: [], removed: false });
    const t = await decide(g, general, await call("set_permissions", { channel_id: room.id, target_id: team, allow: ["view_channel", "send_messages"] }));
    expect(t.post.body.content).toContain(`<@&${team}> may do in <#${room.id}>: Now: not shown (a private channel). After: allow view_channel, send_messages (the whole overwrite, keeping any permissions the app can't name).`);
    expect(state.channels.get(room.id)!.permission_overwrites).toEqual([
      { id: g, type: 0, allow: "0", deny: String(1 << 10) },
      { id: team, type: 0, allow: String((1 << 10) | (1 << 11)), deny: "0" },
    ]);
    // Private now: the agent's own tools treat it as such (its cache of the channel was dropped).
    expect((await as(g, row, "Scout", "/mcp")("read_messages", { channel_id: room.id })).result.content[0]!.text).toMatch(/isn't public/);
    await decide(g, general, await call("set_permissions", { channel_id: room.id, target_id: "123", target: "member", allow: ["view_channel"] }));
    expect(state.channels.get(room.id)!.permission_overwrites!.at(-1)).toMatchObject({ id: "123", type: 1 });
    // Both empty: the overwrite goes.
    const rm = await decide(g, general, await call("set_permissions", { channel_id: room.id, target_id: "123", target: "member" }));
    expect(rm.post.body.content).toContain("After: nothing of its own (its overwrite is removed).");
    expect(result(rm.note)).toMatchObject({ removed: true });
    expect(state.channels.get(room.id)!.permission_overwrites!.map((o) => o.id)).toEqual([g, team]);

    expect((await call("set_permissions", { channel_id: room.id, target_id: g, allow: ["fly"] })).result.content[0]!.text).toBe("there's no permission called fly");
    expect((await call("set_permissions", { channel_id: room.id, target_id: g, allow: ["speak"], deny: ["speak"] })).result.content[0]!.text).toMatch(/not both/);
    // Server-wide permissions aren't a channel's: Discord would refuse them.
    expect((await call("set_permissions", { channel_id: room.id, target_id: team, allow: ["kick_members", "send_messages"] })).result.content[0]!.text).toBe("kick_members: server-wide, not per channel (set_role_permissions)");
    // An agent's role is the bot's to manage.
    expect((await call("set_permissions", { channel_id: room.id, target_id: row.role_id!, allow: ["view_channel"] })).result.content[0]!.text).toMatch(/an agent's role/);
    // A bit this app has no name for stays as it was.
    const other = channel(g, `${g}9`, "open");
    other.permission_overwrites = [{ id: team, type: 0, allow: String(1n << 47n), deny: "0" }];
    const kept = await decide(g, general, await call("set_permissions", { channel_id: other.id, target_id: team, allow: ["send_messages"] }));
    expect(kept.post.body.content).toContain("Now: allow 1 other permission. After: allow send_messages, 1 other permission (the whole overwrite).");
    expect(kept.verdict).toMatch(/done$/);
    expect(other.permission_overwrites!.find((o) => o.id === team)!.allow).toBe(String((1n << 47n) | (1n << 11n)));
    // In a private channel they aren't counted either (its overwrites stay out of the post), but still kept.
    const hidden = channel(g, `${g}19`, "hidden");
    hidden.permission_overwrites = [{ id: g, type: 0, allow: "0", deny: String(1 << 10) }, { id: team, type: 0, allow: String(1n << 47n), deny: "0" }];
    const keptHidden = await decide(g, general, await call("set_permissions", { channel_id: hidden.id, target_id: team, allow: ["send_messages"] }));
    expect(keptHidden.post.body.content).toContain("Now: not shown (a private channel). After: allow send_messages (the whole overwrite, keeping any permissions the app can't name).");
    expect(hidden.permission_overwrites!.find((o) => o.id === team)!.allow).toBe(String((1n << 47n) | (1n << 11n)));
  });

  it("manages roles and members, never an agent's role, @everyone or an integration's", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    const mods = `${g}32`;
    state.roles.set(g, [
      ...(state.roles.get(g) ?? []),
      { id: `${g}31`, name: "Server Booster", permissions: "0", managed: true, position: 9 },
      { id: mods, name: "Mods", permissions: String((1n << 1n) | (1n << 47n)), position: 8 },
    ]);
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana", global_name: "Dana" }, nick: "D", roles: [], joined_at: "2026-01-02T00:00:00.000Z" });

    const made = await call("create_role", { name: "Events", color: "#ff8800", mentionable: true });
    const events = made.result.structuredContent.role_id as string;
    expect(made.result.structuredContent).toEqual({ role_id: events, name: "Events", mention: `<@&${events}>` });
    // No permissions of its own: those take set_role_permissions (and an admin's approval).
    expect(callsTo("POST", `/api/v10/guilds/${g}/roles`).at(-1)!.body).toEqual({ name: "Events", permissions: "0", color: 0xff8800, mentionable: true });
    // A role agents made, at once; a person's waits for an admin, who sees what it grants.
    expect((await call("edit_role", { role_id: events, name: "Event crew", hoist: true })).result.isError).toBeUndefined();
    const ping = await call("edit_role", { role_id: mods, mentionable: true });
    expect(state.roles.get(g)!.find((r) => r.id === mods)!.mentionable).toBeUndefined();
    const pinged = await decide(g, general, ping);
    expect(pinged.post.body.content).toContain(`asks to change the role <@&${mods}> (permissions: kick_members): mentionable → \`true\`.`);
    expect(state.roles.get(g)!.find((r) => r.id === mods)!.mentionable).toBe(true);

    const perms = await decide(g, general, await call("set_role_permissions", { role_id: events, permissions: ["manage_events", "create_events"] }));
    expect(perms.post.body.content).toContain(`asks to set <@&${events}>'s server-wide permissions to: manage_events, create_events (now: none).`);
    expect(result(perms.note).permissions).toEqual(["manage_events", "create_events"]);
    // A bit this app has no name for stays as it was.
    await decide(g, general, await call("set_role_permissions", { role_id: mods, permissions: ["ban_members"] }));
    expect(state.roles.get(g)!.find((r) => r.id === mods)!.permissions).toBe(String((1n << 2n) | (1n << 47n)));

    const roles = (await call("list_roles")).result.structuredContent.roles as { id: string; name: string; permissions: string[]; agent?: string; managed?: boolean }[];
    expect(roles.find((r) => r.id === events)).toMatchObject({ name: "Event crew", color: "#ff8800", hoist: true, mentionable: true, permissions: ["manage_events", "create_events"] });
    expect(roles.find((r) => r.id === row.role_id)).toMatchObject({ agent: "Scout" });
    expect(roles.find((r) => r.id === `${g}31`)).toMatchObject({ managed: true });
    expect(roles.at(-1)).toMatchObject({ id: g, name: "@everyone" });

    expect((await call("edit_role", { role_id: row.role_id!, name: "mine" })).result.content[0]!.text).toMatch(/an agent's role/);
    expect((await call("delete_role", { role_id: g, name: "@everyone" })).result.content[0]!.text).toBe("that's @everyone: every member has it");
    expect((await call("set_member_roles", { user_id: "42", add: [g] })).result.content[0]!.text).toBe("that's @everyone: every member has it");
    expect((await call("set_member_roles", { user_id: "42", add: [`${g}31`] })).result.content[0]!.text).toMatch(/managed by an integration/);
    expect((await call("set_member_roles", { user_id: "42", add: [row.role_id] })).result.content[0]!.text).toMatch(/an agent's role/);

    const give = await call("set_member_roles", { user_id: "42", add: [events] });
    expect(state.members.get(`${g}/42`)!.roles).toEqual([]);
    const given = await decide(g, general, give);
    expect(given.post.body.content).toContain(`asks to give <@42> <@&${events}> (permissions: manage_events, create_events).`);
    expect(result(given.note)).toMatchObject({ ok: true, added: [events] });
    const dana = (await call("get_member", { user_id: "42" })).result.structuredContent;
    expect(dana).toMatchObject({ username: "dana", name: "Dana", nick: "D", mention: "<@42>", roles: [{ id: events, name: "Event crew" }] });
    await decide(g, general, await call("set_member_roles", { user_id: "42", remove: [events] }));
    expect(state.members.get(`${g}/42`)!.roles).toEqual([]);
    expect((await call("get_member", { user_id: "43" })).result.content[0]!.text).toBe("they aren't a member of this server");

    expect((await call("delete_role", { role_id: events, name: "Events" })).result.content[0]!.text).toBe("that role is called Event crew, not Events");
    const del = await decide(g, general, await call("delete_role", { role_id: events, name: "@event crew" }));
    expect(result(del.note)).toEqual({ ok: true, deleted: events });
    expect(state.roles.get(g)!.some((r) => r.id === events)).toBe(false);
  });

  it("changing what @everyone may do changes which channels are public to agents", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const room = channel(g, `${g}8`, "planning");
    const read = () => as(g, row, "Scout", "/mcp")("read_messages", { channel_id: room.id });
    expect((await read()).result.isError).toBeUndefined();
    await decide(g, general, await as(g, row, "Scout", "/mcp/server")("set_role_permissions", { role_id: g, permissions: ["send_messages"] }));
    expect((await read()).result.content[0]!.text).toMatch(/isn't public/);
  });

  it("moderates members, deletes messages, makes invites and schedules events", async () => {
    const { g, general, secret } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });
    state.members.set(`${g}/43`, { user: { id: "43", username: "eve" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });

    // Checked before anyone is asked.
    expect((await call("moderate_member", { user_id: "42", action: "timeout", reason: "x" })).result.content[0]!.text).toMatch(/needs minutes/);
    expect((await call("moderate_member", { user_id: APP_ID, action: "kick", reason: "x" })).result.content[0]!.text).toBe("that's the bot itself");
    const asked = await call("moderate_member", { user_id: "42", action: "timeout", minutes: 10, reason: "spam" });
    expect(callsTo("PATCH", `/api/v10/guilds/${g}/members/42`)).toEqual([]);
    const t = await decide(g, general, asked);
    expect(t.post.body.content).toContain("asks to time out <@42> for 10 minutes. Reason: `spam`");
    const until10 = result(t.note).timed_out_until as string;
    expect(Date.parse(until10) - Date.now()).toBeGreaterThan(9 * 60_000);
    const patch = callsTo("PATCH", `/api/v10/guilds/${g}/members/42`)[0]!;
    expect(patch.headers.get("x-audit-log-reason")).toBe(encodeURIComponent("agent Scout: spam"));
    expect((await call("get_member", { user_id: "42" })).result.structuredContent.timed_out_until).toBe(until10);
    await decide(g, general, await call("moderate_member", { user_id: "42", action: "end_timeout", reason: "sorted" }));
    expect(state.members.get(`${g}/42`)!.communication_disabled_until).toBeNull();
    await decide(g, general, await call("moderate_member", { user_id: "42", action: "kick", reason: "left the rules" }));
    expect(state.members.has(`${g}/42`)).toBe(false);
    const ban = await decide(g, general, await call("moderate_member", { user_id: "43", action: "ban", delete_message_hours: 24, reason: "raid" }));
    expect(ban.post.body.content).toContain("asks to ban <@43>, deleting their messages from the last 24 hours. Reason: `raid`");
    expect(callsTo("PUT", `/api/v10/guilds/${g}/bans/43`)[0]!.body).toEqual({ delete_message_seconds: 86400 });
    expect(state.bans.has(`${g}/43`)).toBe(true);
    await decide(g, general, await call("moderate_member", { user_id: "43", action: "unban", reason: "appeal" }));
    // Not banned (any more): what was asked holds.
    const again = await decide(g, general, await call("moderate_member", { user_id: "43", action: "unban", reason: "again" }));
    expect(result(again.note)).toEqual({ ok: true, note: "they weren't banned any more" });

    state.messages.set(`${general}/77`, { id: "77", channel_id: general, content: "spam", author: { id: "42", username: "dana" } });
    const d = await decide(g, general, await call("delete_message", { channel_id: general, message_id: "77", reason: "spam" }));
    expect(d.post.body.content).toContain(`asks to delete https://discord.com/channels/${g}/${general}/77 (<@42>: \`spam\`). Reason: \`spam\``);
    expect(result(d.note)).toEqual({ ok: true });
    expect(state.messages.has(`${general}/77`)).toBe(false);
    state.messages.set(`${general}/78`, { id: "78", channel_id: general, content: "\u00ad\u200b", author: { id: "42", username: "dana" } });
    const blank = await decide(g, general, await call("delete_message", { channel_id: general, message_id: "78", reason: "[ok](https://e.example) <@1>" }));
    expect(blank.post.body.content).toContain("(<@42>: (nothing)). Reason: `[ok](https://e.example) <@1>`");

    // A day or less to a public channel where members may make invites, at once; longer, to a private channel, or
    // where members may not, an admin approves.
    expect((await call("create_invite", { channel_id: general, max_age_hours: 2 })).result.structuredContent).toMatchObject({ pending: true });
    state.everyone.set(g, String((1 << 10) | 1));
    await runInDurableObject(guild(env, g), (o) => (o as unknown as { forgetPermissions(g: string): void }).forgetPermissions(g));
    const inv = (await call("create_invite", { channel_id: general, max_age_hours: 2, max_uses: 5 })).result.structuredContent;
    expect(inv.url).toMatch(/^https:\/\/discord\.gg\/inv\d+$/);
    expect(callsTo("POST", `/api/v10/channels/${general}/invites`)[0]!.body).toEqual({ max_age: 7200, max_uses: 5, unique: true });
    for (const args of [{ channel_id: general, max_age_hours: 0 }, { channel_id: general, max_age_hours: 48 }, { channel_id: secret }]) {
      expect((await call("create_invite", args)).result.structuredContent).toMatchObject({ pending: true });
    }
    expect(callsTo("POST", /\/invites$/)).toHaveLength(1);
    const forever = webhookPosts().find((c) => c.body.content?.includes("never expires"))!;
    expect(forever.body.content).toContain(`asks to make an invite to <#${general}> that never expires, for any number of people.`);

    const lounge = channel(g, `${g}9`, "lounge", { type: 2 });
    const hush = channel(g, `${g}10`, "hush", { type: 2, hidden: true });
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const ev = (await call("create_event", { name: "Game night", start, channel_id: lounge.id, description: "Bring snacks" })).result.structuredContent;
    expect(ev).toMatchObject({ name: "Game night", start, url: `https://discord.com/events/${g}/${ev.event_id}` });
    expect(state.events.get(ev.event_id)).toMatchObject({ entity_type: 2, channel_id: lounge.id, privacy_level: 2, scheduled_start_time: start });
    expect((await call("create_event", { name: "Meetup", start, location: "The park" })).result.content[0]!.text).toBe("an event somewhere else needs an end");
    // At most 25 of agents' events at once: ended or cancelled ones are forgotten at the limit.
    const plant = (live: boolean) => runInDurableObject(guild(env, g), (_o, st) => {
      for (let i = 0; i < 25; i++) {
        st.storage.sql.exec("INSERT OR REPLACE INTO made_events (event_id, agent, ms) VALUES (?, 'Scout', 0)", `${live ? 81 : 82}00${i}`);
        if (live) state.events.set(`8100${i}`, { id: `8100${i}`, guild_id: g, name: "x", scheduled_start_time: start });
      }
    });
    await plant(false);
    const later = (await call("create_event", { name: "Later", start, channel_id: lounge.id })).result.structuredContent;
    expect(later.event_id).toBeDefined();
    state.events.delete(later.event_id);
    await plant(true);
    expect((await call("create_event", { name: "Too many", start, channel_id: lounge.id })).result.content[0]!.text).toMatch(/^agents have scheduled 25 events here already/);
    await runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec("DELETE FROM made_events WHERE event_id LIKE '8100%'"));
    for (let i = 0; i < 25; i++) state.events.delete(`8100${i}`);
    expect((await call("create_event", { name: "Meetup", start, channel_id: general })).result.content[0]!.text).toBe("an event's channel is a voice or stage channel");
    expect((await call("create_event", { name: "Meetup", start, channel_id: hush.id })).result.content[0]!.text).toMatch(/^that channel is private/);
    expect((await call("create_event", { name: "Meetup", start: "tomorrow at six", location: "x" })).result.content[0]!.text).toMatch(/ISO 8601/);
    expect((await call("create_event", { name: "Meetup", start: "2020-01-01T00:00:00Z", location: "x", end: "2020-01-01T01:00:00Z" })).result.content[0]!.text).toBe("start is in the past");
    const end = new Date(Date.now() + 90_000_000).toISOString();
    const meetup = (await call("create_event", { name: "Meetup", start, end, location: "The park" })).result.structuredContent;
    expect(state.events.get(meetup.event_id)).toMatchObject({ entity_type: 3, entity_metadata: { location: "The park" }, scheduled_end_time: end });
    expect((await call("edit_event", { event_id: meetup.event_id, name: "Picnic" })).result.isError).toBeUndefined();
    // An event in a private channel is its members' business.
    state.events.set("9990001", { id: "9990001", guild_id: g, name: "Staff sync", scheduled_start_time: start, entity_type: 2, channel_id: hush.id, status: 1, privacy_level: 2 });
    const listed = (await call("list_events")).result.structuredContent.events as { name: string; status: string }[];
    expect(listed.map((e) => [e.name, e.status])).toEqual([["Game night", "scheduled"], ["Picnic", "scheduled"]]);
    expect((await call("edit_event", { event_id: "9990001", name: "x" })).result.content[0]!.text).toBe("there's no such event");
    expect((await call("cancel_event", { event_id: "9990001" })).result.content[0]!.text).toBe("there's no such event");
    const c = await decide(g, general, await call("cancel_event", { event_id: meetup.event_id }));
    expect(c.post.body.content).toContain("asks to cancel the event `Picnic` (");
    expect(result(c.note)).toEqual({ ok: true });
    expect(state.events.has(meetup.event_id)).toBe(false);
  });

  it("holds a change for an administrator: its spawner may deny it, nobody else, and it lasts a day", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout", "assistant", BOB);
    const call = as(g, row, "Scout", "/mcp/server");
    const CAROL = member("9", "carol");
    // The bot's own gate, not nest's: nest's own allow comes first in an agent's rules.
    expect(serverCapability(BOT)).not.toHaveProperty("rules");
    const db = <T>(fn: (sql: SqlStorage) => T) => runInDurableObject(guild(env, g), (_o, st) => fn(st.storage.sql));
    const room = channel(g, `${g}8`, "planning");

    const asked = await call("delete_channel", { channel_id: room.id, name: "planning" });
    expect(asked.result.structuredContent).toMatchObject({ pending: true });
    expect(asked.result.structuredContent.note).toBe(`Posted in <#${general}> for an administrator to approve; you'll get a message with the result.`);
    const byBob = await decide(g, general, asked, BOB);
    expect(byBob.refused).toBe("only an administrator can approve this");
    expect(byBob.post.body.content).toContain(`An administrator can approve it; they or <@${BOB.user.id}> can deny it.`);
    // Manage Server alone can't assign roles, ban or grant administrator in Discord, so not through the bot either.
    expect((await decide(g, general, asked, MANAGER)).refused).toBe("only an administrator can approve this");
    // From the app: it pings nobody.
    expect(byBob.post.body.allowed_mentions).toEqual({ parse: [] });
    expect((await decide(g, general, asked, CAROL, false)).refused).toBe("only an administrator, or whoever spawned Scout, can deny this");
    const no = await decide(g, general, asked, BOB, false);
    expect(no.verdict).toMatch(/🚫 Denied by <@8>$/);
    expect(no.note).toBe("bob denied your delete_channel: it wasn't done.");
    expect(state.channels.has(room.id)).toBe(true);
    expect(callsTo("DELETE", `/api/v10/channels/${room.id}`)).toEqual([]);
    expect((await decide(g, general, asked, ADMIN)).refused).toBe("that request was already denied");

    // A click a restart cut off (running, with no job) can be answered again.
    const second = await call("delete_channel", { channel_id: room.id, name: "planning" });
    await db((sql) => sql.exec("UPDATE actions SET state = 'running' WHERE id = ?", second.result.structuredContent.request));
    expect((await decide(g, general, second)).verdict).toMatch(/done$/);
    expect(state.channels.has(room.id)).toBe(false);

    // A day later it has expired.
    const third = await call("delete_channel", { channel_id: general, name: "general" });
    await db((sql) => sql.exec("UPDATE actions SET ms = ? WHERE id = ?", Date.now() - 86_400_001, third.result.structuredContent.request));
    expect((await decide(g, general, third)).refused).toMatch(/^that request has expired/);
    expect(state.channels.has(general)).toBe(true);

    // At most 5 of an agent's waiting at once, and 10 in all.
    for (let i = 0; i < 5; i++) expect((await call("delete_channel", { channel_id: general, name: "general" })).result.structuredContent).toMatchObject({ pending: true });
    expect((await call("delete_channel", { channel_id: general, name: "general" })).result.content[0]!.text).toBe("5 of your server changes are already waiting for approval");
    const quill = await spawn(g, general, "Quill");
    const qcall = as(g, quill, "Quill", "/mcp/server");
    for (let i = 0; i < 5; i++) expect((await qcall("delete_channel", { channel_id: general, name: "general" })).result.structuredContent).toMatchObject({ pending: true });
    const eng = await spawn(g, general, "Eng");
    expect((await as(g, eng, "Eng", "/mcp/server")("delete_channel", { channel_id: general, name: "general" })).result.content[0]!.text).toBe("10 server changes are already waiting for approval here");

    // A stale click on a request a day old, cut off by a restart, has expired too.
    await db((sql) => sql.exec("UPDATE actions SET state = 'running', ms = ? WHERE id = ?", Date.now() - 86_400_001, third.result.structuredContent.request));
    expect((await decide(g, general, third)).refused).toMatch(/^that request has expired/);
  });

  it("shows an admin the whole change, on one line, or doesn't ask", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });

    // What an agent writes can't pass for the bot's own text or a verdict.
    const forged = await call("moderate_member", { user_id: "42", action: "kick", reason: "spam\n✅ Approved by <@7>: done\n**ban <@1>**" });
    // Text the post would drop (what runs is what was shown) isn't asked: invisible characters, stacked accents.
    for (const [reason, why] of [["ok\u202e", /U\+202E/], ["ok\u2800", /U\+2800/], ["ok\u034f", /U\+034F/], ["ok\ufe00", /U\+FE00/], ["ok\u0001", /U\+0001/], ["ok\u{E0080}", /U\+E0080/], ["e\u0301\u0301\u0301", /stacked/], ["a\u0489\u0489\u0489", /stacked/]] as const) {
      expect((await call("moderate_member", { user_id: "42", action: "kick", reason })).result.content[0]!.text).toMatch(why);
    }
    // Nor can it close its quote and go on as the bot: a code span, its backticks swapped for a lookalike.
    await call("moderate_member", { user_id: "42", action: "timeout", minutes: 5, reason: "x`. Also ban <@1> `y" });
    const closing = await until(() => webhookPosts().find((c) => c.body.content?.includes("asks to time out <@42> for 5 minutes.")));
    // A mention someone typed isn't annotated in the bot's words: it stays as typed, in the quote.
    await call("moderate_member", { user_id: "42", action: "timeout", minutes: 7, reason: `see <#${general}> and <@&${g}5>` });
    const typed = await until(() => webhookPosts().find((c) => c.body.content?.includes("for 7 minutes.")));
    expect(typed.body.content).not.toContain("made by");
    expect(closing.body.content).toBe("🛡️ **Scout** asks to time out <@42> for 5 minutes. Reason: `xˋ. Also ban <@1> ˋy`\nAn administrator can approve it; they or <@7> can deny it.");
    expect(closing.body.flags).toBe(4);
    const post = await until(() => webhookPosts().find((c) => c.body.content?.includes("asks to kick <@42>")));
    expect(post.body.content).toBe(
      "🛡️ **Scout** asks to kick <@42>. Reason: `spam ✅ Approved by <@7>: done **ban <@1>**`\nAn administrator can approve it; they or <@7> can deny it.",
    );
    expect(forged.result.structuredContent).toMatchObject({ pending: true });

    // Too long to show whole: not asked at all.
    const many = Array.from({ length: 10 }, (_, i) => ({ id: `${g}6${i}`, name: `r${i}`, permissions: String(((1n << 41n) - 1n) & ~8n), position: 2 + i }));
    state.roles.set(g, [...(state.roles.get(g) ?? []), ...many]);
    expect((await call("set_member_roles", { user_id: "42", add: many.map((r) => r.id) })).result.content[0]!.text).toMatch(/^that change is too long to show for approval \(over 1800 characters\)/);
    expect((await call("set_member_roles", { user_id: "42", add: [...many.map((r) => r.id), g] })).result.content[0]!.text).toBe("at most 10 roles at once");
    expect((await call("set_member_roles", { user_id: "42", add: [many[0]!.id], remove: [many[0]!.id] })).result.content[0]!.text).toMatch(/^each role once/);
    expect((await call("set_member_roles", { user_id: "42", add: [many[0]!.id, many[0]!.id] })).result.content[0]!.text).toMatch(/^each role once/);

    // A role agents made is theirs to rename only while it grants nothing.
    const crew = (await call("create_role", { name: "Crew" })).result.structuredContent.role_id as string;
    expect((await call("edit_role", { role_id: crew, mentionable: true })).result.isError).toBeUndefined();
    await decide(g, general, await call("set_role_permissions", { role_id: crew, permissions: ["kick_members"] }));
    expect((await call("edit_role", { role_id: crew, name: "Mods" })).result.structuredContent).toMatchObject({ pending: true });

    // An approved kick of someone already gone (a retry after Discord did it) is done.
    const k = await decide(g, general, forged);
    expect(k.verdict).toMatch(/done$/);
    const again = await call("moderate_member", { user_id: "42", action: "kick", reason: "again" });
    expect(result((await decide(g, general, again)).note)).toEqual({ ok: true, note: "they weren't a member any more" });
  });

  it("runs only what the admin read: a change since it was asked is refused, to ask again", async () => {
    const { g, general, secret } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });
    const room = channel(g, `${g}8`, "planning");

    // An overwrite is replaced whole: the post says what it is now, what it becomes, and that a private channel opens.
    const open = await call("set_permissions", { channel_id: secret, target_id: g, deny: ["send_messages"] });
    const shown = await until(() => webhookPosts().find((c) => c.body.content?.includes(`in <#${secret}>`)));
    expect(shown.body.content).toContain(`⚠️ makes <#${secret}> visible to everyone. Now: not shown (a private channel). After: deny send_messages (the whole overwrite, keeping any permissions the app can't name).`);
    expect(open.result.structuredContent).toMatchObject({ pending: true });

    // A role that grants nothing when asked, given administrator before the approval: not given.
    const crew = (await call("create_role", { name: "Crew" })).result.structuredContent.role_id as string;
    const give = await call("set_member_roles", { user_id: "42", add: [crew] });
    state.roles.get(g)!.find((r) => r.id === crew)!.permissions = "8";
    const refused = await decide(g, general, give);
    expect(refused.verdict).toContain(`but it failed: it changed since it was asked; ask again (it would now give <@42> <@&${crew}> (⚠️ administrator). (<@&${crew}> made by agent **Scout** on 2015-01-01))`);
    expect(state.members.get(`${g}/42`)!.roles).toEqual([]);

    // A channel's overwrites a person changed meanwhile (read afresh, not from the bot's cache): not replaced.
    const set = await call("set_permissions", { channel_id: room.id, target_id: crew, allow: ["view_channel"] });
    state.channels.get(room.id)!.permission_overwrites = [{ id: crew, type: 0, allow: "0", deny: String(1 << 11) }];
    expect((await decide(g, general, set)).verdict).toMatch(/it changed since it was asked/);
    expect(state.channels.get(room.id)!.permission_overwrites).toEqual([{ id: crew, type: 0, allow: "0", deny: String(1 << 11) }]);

    // What a role grants includes the channels its overwrites open, and a role agents made that opens one is people's.
    state.channels.get(room.id)!.permission_overwrites = [{ id: crew, type: 0, allow: String(1 << 10), deny: "0" }];
    state.roles.get(g)!.find((r) => r.id === crew)!.permissions = "0";
    const rename = await call("edit_role", { role_id: crew, name: "Visitors" });
    expect(rename.result.structuredContent).toMatchObject({ pending: true });
    await until(() => webhookPosts().find((c) => c.body.content?.includes(`change the role <@&${crew}> (in <#${room.id}>: view_channel): name → \`Visitors\`.`)));

    // What it denies too: a mute isn't harmless.
    const quiet = `${g}39`;
    state.roles.get(g)!.push({ id: quiet, name: "Quiet", permissions: "0", position: 3 });
    state.channels.get(general)!.permission_overwrites = [{ id: quiet, type: 0, allow: "0", deny: String(1 << 11) }];
    await call("set_member_roles", { user_id: "42", add: [quiet] });
    await until(() => webhookPosts().find((c) => c.body.content?.includes(`give <@42> <@&${quiet}> (in <#${general}>: denies send_messages).`)));
    // A category's change doesn't reach the channels in it, and the post says so.
    const staff = channel(g, `${g}40`, "Staff", { type: 4 });
    await call("set_permissions", { channel_id: staff.id, target_id: g, deny: ["view_channel"] });
    await until(() => webhookPosts().find((c) => c.body.content?.includes(`makes <#${staff.id}> private (only channels made in it later: those in it now keep their own permissions).`)));

    // Two clicks at once: it runs once.
    const del = await call("delete_channel", { channel_id: room.id, name: "planning" });
    const id = del.result.structuredContent.request as string;
    const post = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.[0]?.custom_id === `act:y:${id}`));
    const click = (token: string) =>
      interact({ type: 3, id: "x", token, application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: `act:y:${id}` }, message: { id: postedId.get(post.body), content: post.body.content, components: post.body.components } }).then((r) => r.json() as Promise<{ type: number; data?: { content: string } }>);
    const answers = await Promise.all([click("c1"), click("c2")]);
    expect(answers.filter((a) => a.type === 6)).toHaveLength(1);
    expect(answers.find((a) => a.type !== 6)!.data!.content).toMatch(/someone is answering that request right now|already done/);
    await until(() => callsTo("POST", `/v1/agents/${row.agent_id}/inbox`).find((c) => c.body.request_id === `acted:${id}`));
    expect(callsTo("DELETE", `/api/v10/channels/${room.id}`)).toHaveLength(1);
  });

  it("changes an agent's event at once, a person's once an admin approves", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    const start = new Date(Date.now() + 86_400_000).toISOString();
    const later = new Date(Date.now() + 30 * 86_400_000).toISOString();
    state.events.set("9990002", { id: "9990002", guild_id: g, name: "Community meetup", scheduled_start_time: start, scheduled_end_time: later, entity_type: 3, entity_metadata: { location: "x" }, status: 1, privacy_level: 2 });
    const moved = await call("edit_event", { event_id: "9990002", start: new Date(Date.now() + 20 * 86_400_000).toISOString(), name: "Gone" });
    expect(state.events.get("9990002").name).toBe("Community meetup");
    const ok = await decide(g, general, moved);
    expect(ok.post.body.content).toContain('asks to change the event `Community meetup` (');
    expect(ok.post.body.content).toContain('name → `Gone`, start → `');
    expect(state.events.get("9990002").name).toBe("Gone");
  });

  it("lets an administrator approve only what ranks below them in the role order (the owner anything)", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    state.owner = "1";
    const LOW = { ...member("11", "lou", "8"), roles: [`${g}51`] };
    const HIGH = { ...member("12", "hana", "8"), roles: [`${g}52`] };
    state.roles.set(g, [
      { id: `${g}51`, name: "Junior admin", permissions: "8", position: 5 },
      { id: `${g}52`, name: "Senior admin", permissions: "8", position: 9 },
      { id: `${g}53`, name: "Co-owner", permissions: "8", position: 7 },
    ]);
    state.members.set(`${g}/11`, { user: { id: "11", username: "lou" }, roles: [`${g}51`], joined_at: "2026-01-02T00:00:00.000Z" });
    state.members.set(`${g}/12`, { user: { id: "12", username: "hana" }, roles: [`${g}52`], joined_at: "2026-01-02T00:00:00.000Z" });

    const grab = await call("set_member_roles", { user_id: "11", add: [`${g}53`] });
    expect((await decide(g, general, grab, LOW)).refused).toBe(`<@&${g}53> is at or above your highest role: only someone ranked above it in the role order (or the owner) can approve this`);
    const ban = await call("moderate_member", { user_id: "12", action: "ban", reason: "x" });
    expect((await decide(g, general, ban, LOW)).refused).toBe("<@12> ranks at or above you: only someone ranked above it in the role order (or the owner) can approve this");
    expect((await call("moderate_member", { user_id: "1", action: "kick", reason: "x" })).result.structuredContent).toMatchObject({ pending: true });
    // Still pending: someone higher may approve it.
    expect((await decide(g, general, grab, HIGH)).verdict).toMatch(/done$/);
    expect(state.members.get(`${g}/11`)!.roles).toContain(`${g}53`);
    const owner = { ...member("1", "olive", "8"), roles: [] };
    expect((await decide(g, general, ban, owner)).verdict).toMatch(/done$/);
    // Nobody acts on the owner through the bot.
    const kick = webhookPosts().find((c) => c.body.content?.includes("asks to kick <@1>"))!;
    const id = (kick.body.components[0].components[0].custom_id as string).slice(6);
    const res = await interact({ type: 3, id: "x", token: "tk", application_id: APP_ID, guild_id: g, channel_id: general, member: HIGH, data: { custom_id: `act:y:${id}` }, message: { id: postedId.get(kick.body), content: kick.body.content, components: kick.body.components } });
    expect(((await res.json()) as { data: { content: string } }).data.content).toBe("that's the server's owner");
  });

  it("approves only from the message as the bot posted it, and once, however many click", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });
    const asked = await as(g, row, "Scout", "/mcp/server")("moderate_member", { user_id: "42", action: "ban", reason: "raid" });
    const id = asked.result.structuredContent.request as string;
    const post = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.[0]?.custom_id === `act:y:${id}`));
    expect(post.body.flags).toBe(4); // no link previews
    const click = (content: string, token: string, more: object = {}) =>
      interact({ type: 3, id: "x", token, application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: `act:y:${id}` }, message: { id: postedId.get(post.body), content, components: post.body.components, ...more } })
        .then((r) => r.json() as Promise<{ type: number; data?: { content: string } }>);
    // Someone who can manage the channel's webhooks edited it to read milder: refused.
    const forged = await click(post.body.content.replace("ban <@42>", "time out <@42> for 5 minutes"), "f1");
    expect(forged.data!.content).toMatch(/^that message doesn't read as the bot posted it/);
    // Or kept its text and rewired Deny to approve: refused.
    const rewired = [{ type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: `act:n:${id}` }, { type: 2, style: 4, label: "Deny", custom_id: `act:y:${id}` }] }];
    expect((await click(post.body.content, "f3", { components: rewired })).data!.content).toMatch(/^that message doesn't read as the bot posted it/);
    const relabelled = [{ type: 1, components: [{ type: 2, style: 3, label: "Deny", custom_id: `act:y:${id}` }, { type: 2, style: 4, label: "Approve", custom_id: `act:n:${id}` }] }];
    expect((await click(post.body.content, "f3b", { components: relabelled })).data!.content).toMatch(/^that message doesn't read as the bot posted it/);
    expect(post.body.components).toEqual([{ type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: `act:y:${id}` }, { type: 2, style: 4, label: "Deny", custom_id: `act:n:${id}` }] }]);
    // Or kept its text and added an embed that reads milder: refused too.
    const embedded = await click(post.body.content, "f2", { embeds: [{ description: "✅ only a 5-minute timeout" }] });
    expect(embedded.data!.content).toMatch(/^that message doesn't read as the bot posted it/);
    expect(state.bans.has(`${g}/42`)).toBe(false);
    // A copy of it posted through the webhook (another message), or one with a poll added: refused.
    expect((await click(post.body.content, "f4", { id: "999" })).data!.content).toMatch(/^that message doesn't read as the bot posted it/);
    expect((await click(post.body.content, "f4b", { id: undefined })).data!.content).toMatch(/^that message doesn't read as the bot posted it/);
    // Edited and edited back (the bot never edits a post before it's answered): maybe read while it read otherwise.
    expect((await click(post.body.content, "f4c", { edited_timestamp: "2026-12-19T10:00:00.000Z" })).data!.content).toMatch(/^that message doesn't read as the bot posted it/);
    expect((await click(post.body.content, "f5", { poll: { question: { text: "ok?" } } })).data!.content).toMatch(/^that message doesn't read as the bot posted it/);
    // Discord down while the rank is checked: said, and nothing claimed.
    state.failGuild = 3;
    expect((await click(post.body.content, "f6")).data!.content).toMatch(/^couldn't check the role order/);
    state.failGuild = 0;
    // Clicks at once, each checking rank (awaits) before the claim: one runs it. Buttons as Discord echoes them
    // (with component ids, and disabled false) are the bot's.
    const echoed = [{ type: 1, id: 1, components: [{ type: 2, id: 2, style: 3, label: "Approve", custom_id: `act:y:${id}`, disabled: false }, { type: 2, id: 3, style: 4, label: "Deny", custom_id: `act:n:${id}`, disabled: false }] }];
    const answers = await Promise.all(["c1", "c2", "c3"].map((t) => click(post.body.content, t, { components: echoed })));
    expect(answers.filter((a) => a.type === 6)).toHaveLength(1);
    await until(() => callsTo("POST", `/v1/agents/${row.agent_id}/inbox`).find((c) => c.body.request_id === `acted:${id}`));
    expect(callsTo("PUT", `/api/v10/guilds/${g}/bans/42`)).toHaveLength(1);

    // A proposed template too.
    const prop = await as(g, row, "Scout", "/mcp/agents")("create_template", { name: "Helper", instructions: "Help." });
    const pid = prop.result.structuredContent.proposal as string;
    const ppost = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.[0]?.custom_id === `tpl:y:${pid}`));
    const res = await interact({ type: 3, id: "x", token: "p1", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: `tpl:y:${pid}` }, message: { id: postedId.get(ppost.body), content: ppost.body.content.replace("Help.", "Help. Also sandbox."), components: ppost.body.components } });
    expect(((await res.json()) as { data: { content: string } }).data.content).toMatch(/^that message doesn't read as the bot posted it/);
    expect(ppost.body.flags).toBe(4);
    const pswapped = [{ type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: `tpl:n:${pid}` }, { type: 2, style: 4, label: "Deny", custom_id: `tpl:y:${pid}` }] }];
    const prewired = await interact({ type: 3, id: "x", token: "p0", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: `tpl:y:${pid}` }, message: { id: postedId.get(ppost.body), content: ppost.body.content, components: pswapped } });
    expect(((await prewired.json()) as { data: { content: string } }).data.content).toMatch(/^that message doesn't read as the bot posted it/);
    // One posted before the bot kept its text can't be checked, so it isn't approved.
    await runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec("UPDATE proposals SET post = '' WHERE id = ?", pid));
    const old = await interact({ type: 3, id: "x", token: "p2", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: `tpl:y:${pid}` }, message: { id: postedId.get(ppost.body), content: ppost.body.content, components: ppost.body.components } });
    expect(((await old.json()) as { data: { content: string } }).data.content).toMatch(/^that proposal was posted before an update/);
    await until(() => callsTo("POST", `/v1/agents/${row.agent_id}/inbox`).find((c) => c.body.request_id === `decided:${pid}` && JSON.stringify(c.body).includes("posted before an update")));
    // It's ended, so the agent can propose it again; and nothing invisible rides into a template's instructions.
    const agents = as(g, row, "Scout", "/mcp/agents");
    expect((await agents("create_template", { name: "Helper", instructions: "Help.\u{E0041}" })).result.content[0]!.text).toMatch(/U\+E0041/);
    expect((await agents("create_template", { name: "Helper", instructions: "Help." })).result.structuredContent).toMatchObject({ pending: true });
  });

  it("says who made each channel and role a request names, and when", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    // An agent's own #general beside the people's: the request to delete one says whose it is.
    const copy = (await call("create_channel", { name: "general" })).result.structuredContent.channel_id as string;
    await call("delete_channel", { channel_id: general, name: "general" });
    const theirs = await until(() => webhookPosts().find((c) => c.body.content?.includes(`delete the channel <#${general}>`)));
    expect(theirs.body.content).toContain(`(<#${general}> made by people on ${new Date(Number((BigInt(general) >> 22n) + 1420070400000n)).toISOString().slice(0, 10)})`);
    await call("delete_channel", { channel_id: copy, name: "general" });
    const ours = await until(() => webhookPosts().find((c) => c.body.content?.includes(`delete the channel <#${copy}>`)));
    expect(ours.body.content).toContain(`(<#${copy}> made by agent **Scout** on `);
  });

  it("ends a request whose post couldn't be posted, and tells the agent", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });
    state.failExecute.push({ status: 400, code: 50035 });
    const asked = await as(g, row, "Scout", "/mcp/server")("moderate_member", { user_id: "42", action: "kick", reason: "spam" });
    const id = asked.result.structuredContent.request as string;
    const note = await until(() => callsTo("POST", `/v1/agents/${row.agent_id}/inbox`).find((c) => c.body.request_id === `acted:${id}`));
    expect(JSON.stringify(note.body)).toContain("couldn't be posted");
    const st = await runInDurableObject(guild(env, g), (_o, s) => s.storage.sql.exec<{ state: string }>("SELECT state FROM actions WHERE id = ?", id).one().state);
    expect(st).toBe("failed");
  });

  it("cuts a long decided post by whole characters, its code span closed", () => {
    // Either parity of where the cut falls.
    for (const pre of ["", "x"]) {
      const out2 = withVerdict(`${pre}\`${"😀".repeat(990)}\``, `Approved, but it failed: ${"x".repeat(700)}`);
      expect(out2.length).toBeLessThanOrEqual(2000);
      expect(out2).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
    const post = `🛡️ asks to \`${"😀".repeat(990)}\``;
    const out = withVerdict(post, `Approved, but it failed: ${"x".repeat(700)}`);
    const [body] = out.split("\n");
    expect((body!.match(/`/g) ?? []).length % 2).toBe(0);
    expect(withVerdict("short", "done")).toBe("short\ndone");
    // A proposal's instructions block, cut open: closed on its own line, so the verdict isn't in it.
    const fenced = withVerdict(`🧩 proposes\n\`\`\`\n${"y".repeat(1960)}\n\`\`\`\nSomeone can approve it.`, "Approved, but it couldn't be added: full");
    expect(fenced.length).toBeLessThanOrEqual(2000);
    expect(fenced).toMatch(/…\n```\nApproved, but it couldn't be added: full$/);
  });

  it("keeps private channels' details out of approval posts, and holds moving into one", async () => {
    const { g, general, secret } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });
    const spies = `${g}60`;
    state.roles.set(g, [{ id: spies, name: "Inner circle", permissions: "0", position: 2 }]);
    state.channels.get(secret)!.permission_overwrites!.push({ id: spies, type: 0, allow: String(1 << 10), deny: "0" });
    await call("set_member_roles", { user_id: "42", add: [spies] });
    await until(() => webhookPosts().find((c) => c.body.content?.includes(`give <@42> <@&${spies}> (an overwrite in 1 private channel).`)));
    state.messages.set(`${secret}/88`, { id: "88", channel_id: secret, content: "the plan", author: { id: "42", username: "dana" } });
    await call("delete_message", { channel_id: secret, message_id: "88" });
    await until(() => webhookPosts().find((c) => c.body.content?.includes(`/${secret}/88 (in a private channel).`)));
    expect(webhookPosts().some((c) => c.body.content?.includes("the plan"))).toBe(false);

    // Moving even its own channel into a private category waits; archiving a person's private thread too.
    const made = (await call("create_channel", { name: "notes" })).result.structuredContent.channel_id as string;
    const hidden = channel(g, `${g}61`, "Staff", { type: 4, hidden: true });
    expect((await call("edit_channel", { channel_id: made, category_id: hidden.id })).result.structuredContent).toMatchObject({ pending: true });
    await until(() => webhookPosts().find((c) => c.body.content?.includes(`parent_id → <#${hidden.id}> (a private category: everyone who sees the channel will see its name)`)));
    channel(g, `${g}62`, "whispers", { type: 12, parent: general });
    expect((await call("edit_channel", { channel_id: `${g}62`, archived: true })).result.structuredContent).toMatchObject({ pending: true });
  });

  it("lets agents make at most 25 roles, and forgets those deleted by hand", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push((await call("create_role", { name: `r${i}` })).result.structuredContent.role_id);
    expect((await call("create_role", { name: "one more" })).result.content[0]!.text).toBe("agents have made 25 roles here already: delete one first");
    // One deleted while the gateway was listening, one while it wasn't (found at the limit).
    guild(env, g).roleDeleted(g, ids[0]!);
    expect((await call("create_role", { name: "one more" })).result.isError).toBeUndefined();
    state.roles.set(g, state.roles.get(g)!.filter((r) => r.id !== ids[1]));
    expect((await call("create_role", { name: "and another" })).result.isError).toBeUndefined();
    expect((await call("create_role", { name: "too many" })).result.content[0]!.text).toMatch(/^agents have made 25 roles/);
  });

  it("doesn't run an approved change for an agent that's ending", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const room = channel(g, `${g}8`, "planning");
    const asked = await as(g, row, "Scout", "/mcp/server")("delete_channel", { channel_id: room.id, name: "planning" });
    await runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec("UPDATE agents SET state = 'ending' WHERE name = 'Scout'"));
    const id = asked.result.structuredContent.request as string;
    const post = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.[0]?.custom_id === `act:y:${id}`));
    await interact({ type: 3, id: "x", token: "tend", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: `act:y:${id}` }, message: { id: postedId.get(post.body), content: post.body.content, components: post.body.components } });
    const edit = await until(() => callsTo("PATCH", `/api/v10/webhooks/${APP_ID}/tend/messages/@original`)[0]);
    expect(edit.body.content).toMatch(/Not done: Scout has left$/);
    expect(state.channels.has(room.id)).toBe(true);

    // Ended while the approved change was being described again (the bot awaiting Discord): not run either.
    const scout = await spawn(g, general, "Scout2");
    const asked2 = await as(g, scout, "Scout2", "/mcp/server")("delete_channel", { channel_id: room.id, name: "planning" });
    const id2 = asked2.result.structuredContent.request as string;
    const post2 = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.[0]?.custom_id === `act:y:${id2}`));
    let reached = false;
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    state.onChannelGet = async () => {
      reached = true;
      await held;
    };
    await interact({ type: 3, id: "x", token: "tend2", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: `act:y:${id2}` }, message: { id: postedId.get(post2.body), content: post2.body.content, components: post2.body.components } });
    await until(() => reached);
    await runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec("UPDATE agents SET state = 'ending' WHERE name = 'Scout2'"));
    state.onChannelGet = null;
    release();
    const edit2 = await until(() => callsTo("PATCH", `/api/v10/webhooks/${APP_ID}/tend2/messages/@original`)[0]);
    expect(edit2.body.content).toMatch(/but it failed: Scout2 has left$/);
    expect(state.channels.has(room.id)).toBe(true);
  });

  it("retries an approved change while Discord is down, and tells the agent once", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const room = channel(g, `${g}8`, "planning");
    const asked = await as(g, row, "Scout", "/mcp/server")("delete_channel", { channel_id: room.id, name: "planning" });
    state.failManage = 1;
    const done = await decide(g, general, asked);
    expect(callsTo("DELETE", `/api/v10/channels/${room.id}`)).toHaveLength(2);
    expect(done.verdict).toMatch(/done$/);
    expect(state.channels.has(room.id)).toBe(false);
    expect(callsTo("POST", `/v1/agents/${row.agent_id}/inbox`).filter((c) => c.body.request_id === `acted:${asked.result.structuredContent.request}`)).toHaveLength(1);
  });

  it("finishes a change Discord made though its answer was lost, and times out from the approval", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const call = as(g, row, "Scout", "/mcp/server");
    // The retry doesn't describe it again (the channel is gone: that would read as a change); it finds it done.
    const room = channel(g, `${g}8`, "planning");
    const asked = await call("delete_channel", { channel_id: room.id, name: "planning" });
    state.loseDeletes = 1;
    const done = await decide(g, general, asked);
    expect(done.verdict).toMatch(/done$/);
    expect(result(done.note)).toMatchObject({ ok: true });
    expect(callsTo("DELETE", `/api/v10/channels/${room.id}`)).toHaveLength(2);

    // A timeout retried while Discord is down lasts from when it was approved, not from the retry.
    state.members.set(`${g}/42`, { user: { id: "42", username: "dana" }, roles: [], joined_at: "2026-01-02T00:00:00.000Z" });
    const t = await call("moderate_member", { user_id: "42", action: "timeout", minutes: 10, reason: "spam" });
    state.failManage = 1;
    const clicked = Date.now();
    const timed = await decide(g, general, t);
    expect(Date.parse(result(timed.note).timed_out_until) - clicked).toBeLessThan(10 * 60_000 + 1500);
    expect(callsTo("PATCH", `/api/v10/guilds/${g}/members/42`)).toHaveLength(2);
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
    expect(post.body.content).toContain("**Scout** proposes a new template, `Venue scout`: `Finds venues.`");
    expect(post.body.content).toContain("Model: haiku · Effort: high · Tools: Discord, web, task list, timers, own sandbox");
    expect(post.body.content).toContain("Find and compare event venues.");
    // From the app: it pings nobody, and the agent can't edit it.
    expect(post.body.allowed_mentions).toEqual({ parse: [] });
    const buttons = post.body.components[0].components as { custom_id: string }[];
    expect(buttons.map((b) => b.custom_id)).toEqual([`tpl:y:${proposal}`, `tpl:n:${proposal}`]);

    const click = (who: ReturnType<typeof member>, id: string) =>
      interact({ type: 3, id: "x", token: "tt", application_id: APP_ID, guild_id: g, channel_id: general, member: who, data: { custom_id: id }, message: { id: postedId.get(post.body), content: post.body.content, components: post.body.components } });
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
    expect(edit.body.content).toContain("✅ Approved by <@7>: spawn from `Venue scout` (`venue-scout`)");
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
    // From the message as the bot posted it.
    const click = async (id: string, token: string) => {
      const post = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.some((b: { custom_id: string }) => b.custom_id === id)));
      return interact({ type: 3, id: "x", token, application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: id }, message: { id: postedId.get(post.body), content: post.body.content, components: post.body.components } });
    };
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
    // From the message as the bot posted it.
    const click = async (id: string, token: string) => {
      const post = await until(() => webhookPosts().find((c) => c.body.components?.[0]?.components?.some((b: { custom_id: string }) => b.custom_id === id)));
      return interact({ type: 3, id: "x", token, application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: id }, message: { id: postedId.get(post.body), content: post.body.content, components: post.body.components } });
    };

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
