// Telegram groups' pins, end to end: the bot's webhook (POST /hooks/telegram), linking a group to a server by an
// agent's code, the pins kept per server, and the agents' tools at /mcp/telegram.

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { directory, guild } from "../../src/env";
import { webhookSecret } from "../../src/telegram";
import { BOT, channel, command, identity, install, mcp, member, reset, state, TG_BOT, telegramUpdate } from "./fakes";

beforeAll(install);
beforeEach(reset);

let guildSeq = 9000;
let chatSeq = 1_000_000;
let updateSeq = 1;
const ADMIN = member("7", "alice", "40");

const until = <T>(fn: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> =>
  vi.waitFor(async () => {
    const v = await fn();
    if (!v) throw new Error("not yet");
    return v;
  }, { timeout: 5000, interval: 20 });

/** A server with an agent in it, and a way to call its Telegram tools. */
async function server() {
  const g = String(++guildSeq);
  const general = channel(g, `${g}1`, "general").id;
  const res = await command(g, general, ADMIN, "spawn", { template: "assistant", name: "Planner" });
  expect(res.status).toBe(200);
  const row = await until(async () => (await guild(env, g).list(g)).find((a) => a.name === "Planner" && a.state === "live"));
  const call = async (tool: string, args: Record<string, unknown> = {}) => {
    const token = await identity({ sub: row.agent_id, labels: { app: "discord", guild: g, name: "Planner" }, aud: `${BOT}/mcp/telegram` });
    const r = await mcp(token, "tools/call", { name: tool, arguments: args, _meta: { "nest/call": `${tool}-${Math.random()}` } }, "/mcp/telegram");
    expect(r.status).toBe(200);
    const body = (await r.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } };
    return body.result;
  };
  return { g, call };
}

/** A supergroup the bot is in, with `pinned` pinned now (Telegram's getChat). */
function group(title: string, o: { pinned?: string; username?: string; basic?: boolean } = {}) {
  const id = o.basic ? -++chatSeq : Number(`-100${++chatSeq}`);
  const chat = { id, type: o.basic ? "group" : "supergroup", title, ...(o.username ? { username: o.username } : {}) };
  state.telegram.chats.set(String(id), { ...chat, ...(o.pinned ? { pinned_message: { message_id: 5, date: 1_760_000_000, chat, from: { id: 3, first_name: "Cam" }, text: o.pinned } } : {}) });
  return chat;
}

const nowS = () => Math.floor(Date.now() / 1000);
const ana = { id: 1, is_bot: false, first_name: "Ana", username: "ana" };
const send = (chat: { id: number; type: string; title: string }, text: string, from = ana) =>
  telegramUpdate({ update_id: ++updateSeq, message: { message_id: ++updateSeq, date: Math.floor(Date.now() / 1000), chat, from, text } });
const pin = (chat: { id: number; type: string; title: string }, messageId: number, text: string, at = Math.floor(Date.now() / 1000), update = ++updateSeq) =>
  telegramUpdate({
    update_id: update,
    message: { message_id: ++updateSeq, date: at, chat, from: ana, pinned_message: { message_id: messageId, date: at - 60, chat, from: { id: 2, first_name: "Ben" }, text } },
  });

async function link(call: (tool: string) => Promise<{ structuredContent?: any }>, chat: { id: number; type: string; title: string }) {
  const code = (await call("telegram_link_code")).structuredContent;
  expect((await send(chat, code.send)).status).toBe(200);
  return code;
}

describe("telegram", () => {
  it("setup points the bot's updates at the hook, with a secret from its token", async () => {
    const res = await SELF.fetch(`${BOT}/admin/setup`, { method: "POST", headers: { authorization: "Bearer admin-token" } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).telegram).toEqual({ webhook: `${BOT}/hooks/telegram`, set: true, bot: `@${TG_BOT}` });
    expect(state.telegram.webhook).toEqual({ url: `${BOT}/hooks/telegram`, secret_token: await webhookSecret(env.TELEGRAM_BOT_TOKEN!), allowed_updates: ["message", "my_chat_member"] });
  });

  it("refuses updates without the secret", async () => {
    const chat = group("Ski trip");
    expect((await telegramUpdate({ update_id: 1, message: { message_id: 1, date: 1, chat, text: "/link@x" } }, "wrong")).status).toBe(401);
    const { SELF: self } = await import("cloudflare:test");
    expect((await self.fetch(`${BOT}/hooks/telegram`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await self.fetch(`${BOT}/hooks/telegram`)).status).toBe(405);
    expect(state.telegram.sent).toEqual([]);
  });

  it("links a group by an agent's code and gives its pins, the new ones by cursor", async () => {
    const { call } = await server();
    const chat = group("Ski trip", { pinned: "Cabin booked: Jan 9-12", username: "skitrip" });
    const code = await link(call, chat);
    expect(code.bot).toBe(`@${TG_BOT}`);
    expect(code.send).toBe(`/link@${TG_BOT} ${code.code}`);
    expect(code.code).toMatch(/^[A-Z2-9]{10}$/);
    // The bot answers in the group, to the message that linked it.
    expect(state.telegram.sent.at(-1)).toMatchObject({ chat_id: String(chat.id), text: expect.stringMatching(/^Linked\./) });
    expect(state.telegram.sent.at(-1)!.reply_parameters?.message_id).toBeGreaterThan(0);

    const chats = (await call("telegram_chats")).structuredContent.chats;
    expect(chats).toEqual([expect.objectContaining({ chat_id: String(chat.id), title: "Ski trip", type: "supergroup", link: "https://t.me/skitrip", linked_by: "Ana (@ana)", pins: 1 })]);

    // What was pinned when it was linked: found pinned, with no pin time.
    const first = (await call("telegram_pins")).structuredContent;
    expect(first.pins).toEqual([
      expect.objectContaining({ chat: "Ski trip", text: "Cabin booked: Jan 9-12", author: "Cam", found_pinned_at: expect.any(String), link: "https://t.me/skitrip/5" }),
    ]);
    expect(first.pins[0].pinned_at).toBeUndefined();

    // A pin: one new pin after the cursor. Telegram sending it again (the same update) is nothing new.
    const pinnedAt = Math.floor(Date.now() / 1000);
    expect((await pin(chat, 40, "Dinner Friday 7pm at Luigi's", pinnedAt, 777)).status).toBe(200);
    const next = (await call("telegram_pins", { after: first.next_after })).structuredContent;
    expect(next.pins).toEqual([expect.objectContaining({ text: "Dinner Friday 7pm at Luigi's", author: "Ben", pinned_by: "Ana (@ana)", pinned_at: expect.any(String), link: "https://t.me/skitrip/40" })]);
    expect(next.more).toBe(false);
    expect((await pin(chat, 40, "Dinner Friday 7pm at Luigi's", pinnedAt, 777)).status).toBe(200);
    expect((await call("telegram_pins", { after: next.next_after })).structuredContent.pins).toEqual([]);

    // The message found pinned, then told of: it gets its pin time, and isn't new again.
    const at = Math.floor(Date.now() / 1000) - 3600;
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 6, date: at, chat, from: ana, pinned_message: { message_id: 5, date: at - 60, chat, text: "Cabin booked: Jan 9-12" } } });
    expect((await call("telegram_pins", { after: next.next_after })).structuredContent.pins).toEqual([]);
    expect((await call("telegram_pins")).structuredContent.pins[0]).toMatchObject({ message_id: 5, pinned_at: new Date(at * 1000).toISOString() });

    // Pinned again later: new again.
    await pin(chat, 40, "Dinner Friday 7pm at Luigi's", Math.floor(Date.now() / 1000) + 60);
    expect((await call("telegram_pins", { after: next.next_after })).structuredContent.pins.map((p: any) => p.message_id)).toEqual([40]);
  });

  it("pages the new pins, and filters by group", async () => {
    const { call } = await server();
    const a = group("A");
    const b = group("B");
    await link(call, a);
    await link(call, b);
    for (let i = 0; i < 5; i++) await pin(a, 100 + i, `a${i}`);
    await pin(b, 200, "b0");
    const p1 = (await call("telegram_pins", { after: 0, limit: 4 })).structuredContent;
    expect(p1.pins.map((p: any) => p.text)).toEqual(["a0", "a1", "a2", "a3"]);
    expect(p1.more).toBe(true);
    const p2 = (await call("telegram_pins", { after: p1.next_after, limit: 4 })).structuredContent;
    expect(p2.pins.map((p: any) => p.text)).toEqual(["a4", "b0"]);
    expect(p2.more).toBe(false);
    expect((await call("telegram_pins", { chat_id: String(b.id) })).structuredContent.pins.map((p: any) => p.text)).toEqual(["b0"]);
    // Without a cursor, the newest, oldest first.
    const newest = (await call("telegram_pins", { limit: 2 })).structuredContent;
    expect(newest.pins.map((p: any) => p.text)).toEqual(["a4", "b0"]);
    expect(newest.older).toBe(true);
    expect((await call("telegram_pins", { after: -1 })).isError).toBe(true);
    expect((await call("telegram_pins", { limit: 51 })).isError).toBe(true);
  });

  it("takes a code once, for an hour, from a command to this bot", async () => {
    const { g, call } = await server();
    const chat = group("Book club");
    const other = group("Other");
    const code = (await call("telegram_link_code")).structuredContent;

    // Another bot's command, or a code the bot never gave: nothing linked.
    await send(chat, `/link@some_other_bot ${code.code}`);
    expect(state.telegram.sent).toEqual([]);
    await send(chat, `/link@${TG_BOT} WRONGCODE2`);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/isn't one I know/);
    expect((await call("telegram_chats")).structuredContent.chats).toEqual([]);
    // Without a code: how to get one.
    await send(chat, `/link@${TG_BOT}`);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/ask an agent/);

    // Lower case works; then the code is the group's: another group can't use it, the same group can again.
    await send(chat, `/link@${TG_BOT} ${code.code.toLowerCase()}`);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/^Linked\./);
    await send(other, code.send);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/isn't one I know/);
    await send(chat, code.send);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/^Linked\./);
    expect((await call("telegram_chats")).structuredContent.chats.map((c: any) => c.title)).toEqual(["Book club"]);

    // An hour later, a code doesn't work.
    const late = (await call("telegram_link_code")).structuredContent;
    await runInDurableObject(directory(env), (_o, ctx) => {
      ctx.storage.sql.exec("UPDATE tg_codes SET expires_ms = ? WHERE code = ?", Date.now() - 1, late.code);
    });
    await send(other, late.send);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/isn't one I know/);
    expect(await directory(env).telegramGuild(String(other.id))).toBeNull();
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(g);

    // Once the group is unlinked (the bot removed), its used code doesn't link it again after the hour.
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat, from: ana, date: nowS(), old_chat_member: { status: "member" }, new_chat_member: { status: "left", user: { id: 4242, is_bot: true } } } });
    await runInDurableObject(directory(env), (_o, ctx) => {
      ctx.storage.sql.exec("UPDATE tg_codes SET expires_ms = ? WHERE code = ?", Date.now() - 1, code.code);
    });
    await send(chat, code.send);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/isn't one I know/);
    expect(await directory(env).telegramGuild(String(chat.id))).toBeNull();

    // At most 5 waiting (the expired one no longer counts).
    for (let i = 0; i < 5; i++) expect((await call("telegram_link_code")).isError).toBeFalsy();
    expect((await call("telegram_link_code")).isError).toBe(true);
  });

  it("keeps each server to its own groups, and moves a group only by an admin", async () => {
    const one = await server();
    const two = await server();
    const chat = group("Trip");
    const loose = group("Not linked");
    await link(one.call, chat);
    await pin(chat, 9, "Flights on the 3rd");
    await pin(loose, 9, "Secret plans");
    expect((await one.call("telegram_pins")).structuredContent.pins.map((p: any) => p.text)).toEqual(["Flights on the 3rd"]);
    expect((await two.call("telegram_pins")).structuredContent.pins).toEqual([]);
    expect((await two.call("telegram_chats")).structuredContent.chats).toEqual([]);

    // Another server's code from a member who isn't an admin: refused, and the code stays unused.
    const code = (await two.call("telegram_link_code")).structuredContent;
    await send(chat, code.send);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/Only a group admin/);
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(one.g);
    // From an admin: the group moves, and the first server loses it and its pins.
    state.telegram.admins.add(`${chat.id}/${ana.id}`);
    await send(chat, code.send);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/^Linked\./);
    expect((await one.call("telegram_chats")).structuredContent.chats).toEqual([]);
    expect((await one.call("telegram_pins")).structuredContent.pins).toEqual([]);
    expect((await two.call("telegram_chats")).structuredContent.chats.map((c: any) => c.title)).toEqual(["Trip"]);
    await pin(chat, 10, "Hotel booked");
    expect((await two.call("telegram_pins")).structuredContent.pins.map((p: any) => p.text)).toEqual(["Hotel booked"]);

    // Posting as another chat (a channel) isn't an admin's; Telegram failing to say is no admin either.
    const back = (await one.call("telegram_link_code")).structuredContent;
    const channelChat = { id: -100777, type: "channel", title: "Some channel" };
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: ++updateSeq, date: 1, chat, from: { id: 136817688, first_name: "Channel", username: "Channel_Bot" }, sender_chat: channelChat, text: back.send } });
    expect(state.telegram.sent.at(-1)!.text).toMatch(/Only a group admin/);
    state.telegram.failMember = true;
    await send(chat, back.send);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/Only a group admin/);
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(two.g);
    // An admin posting as the group (anonymous: `from` is Telegram's stand-in bot) may move it back, named as the group.
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: ++updateSeq, date: 1, chat, from: { id: 1087968824, first_name: "Group", username: "GroupAnonymousBot" }, sender_chat: chat, text: back.send } });
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(one.g);
    expect((await one.call("telegram_chats")).structuredContent.chats.map((c: any) => c.linked_by)).toEqual(["Trip"]);
    // The group's creator may move it too.
    state.telegram.failMember = false;
    const bob = { id: 5, is_bot: false, first_name: "Bob", username: "bob" };
    state.telegram.creators.add(`${chat.id}/${bob.id}`);
    await send(chat, (await two.call("telegram_link_code")).structuredContent.send, bob);
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(two.g);
  });

  it("at most 20 groups per server", async () => {
    const { call } = await server();
    for (let i = 0; i < 20; i++) await link(call, group(`G${i}`));
    const extra = group("One too many");
    await link(call, extra);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/20 Telegram groups/);
    expect(await directory(env).telegramGuild(String(extra.id))).toBeNull();
  });

  it("repairs what a failed step left: the directory's link decides", async () => {
    const one = await server();
    const two = await server();
    const chat = group("Moving");
    await link(one.call, chat);
    // The link moved to the second server, and neither server was told (the hook failed after the directory's step).
    const code = (await two.call("telegram_link_code")).structuredContent;
    expect(await directory(env).redeemTelegram(code.code, String(chat.id), true)).toEqual({ guild: two.g, previous: one.g });
    // The first drops it on its next read; the second lists it on its next, named once Telegram is asked.
    expect((await one.call("telegram_chats")).structuredContent.chats).toEqual([]);
    expect((await two.call("telegram_chats")).structuredContent.chats.map((c: any) => [c.chat_id, c.title])).toEqual([[String(chat.id), "Moving"]]);
    await pin(chat, 12, "Ferry at 8");
    expect((await two.call("telegram_pins")).structuredContent.pins.map((p: any) => p.text)).toEqual(["Ferry at 8"]);
    // A pin that was on its way to the first server when the group moved lands there, and is gone by its next read.
    await guild(env, one.g).telegramPin(one.g, { id: String(chat.id), title: "Moving", type: "supergroup", username: null }, { message_id: 13, pinned_ms: Date.now(), pinned_by: null, author: null, sent_ms: null, text: "late" });
    expect((await one.call("telegram_pins")).structuredContent.pins).toEqual([]);

    // Telegram sends the link's update again after the code's hour: it links again, rather than refusing.
    await runInDurableObject(directory(env), (_o, ctx) => {
      ctx.storage.sql.exec("UPDATE tg_codes SET expires_ms = ? WHERE code = ?", Date.now() - 1, code.code);
    });
    state.telegram.admins.add(`${chat.id}/${ana.id}`);
    await send(chat, code.send);
    expect(state.telegram.sent.at(-1)!.text).toMatch(/^Linked\./);
    expect((await two.call("telegram_chats")).structuredContent.chats.map((c: any) => c.linked_by)).toEqual(["Ana (@ana)"]);
  });

  it("a refresh drops a group Telegram refuses only from the server it's linked to", async () => {
    const one = await server();
    const two = await server();
    const chat = group("Moving");
    await link(one.call, chat);
    // While the first server asks Telegram for the group, the group is moved to the second; Telegram then refuses.
    const code = (await two.call("telegram_link_code")).structuredContent;
    state.telegram.onGetChat = async (id) => {
      if (id !== String(chat.id)) return;
      state.telegram.onGetChat = null;
      await directory(env).redeemTelegram(code.code, id, true);
      state.telegram.refuse.add(id);
    };
    await one.call("telegram_chats");
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(two.g);

    // A sync that read a link before the group was linked again here unlinks only the link it read.
    const face = { id: String(chat.id), title: "Moving", type: "supergroup", username: null };
    state.telegram.refuse.clear();
    await guild(env, two.g).telegramLinked(two.g, face, "Ana");
    await guild(env, two.g).telegramUnlinked(two.g, String(chat.id), 1);
    expect((await two.call("telegram_chats")).structuredContent.chats.map((c: any) => c.linked_by)).toEqual(["Ana"]);
  });

  it("a read doesn't show a pin it found for a group moved while it asked Telegram", async () => {
    const one = await server();
    const two = await server();
    const chat = group("Moving", { pinned: "Moved plans" });
    const code1 = (await one.call("telegram_link_code")).structuredContent;
    expect(await directory(env).redeemTelegram(code1.code, String(chat.id), false)).toEqual({ guild: one.g, previous: null });
    await guild(env, one.g).telegramLinked(one.g, { id: String(chat.id), title: "Moving", type: "supergroup", username: null }, "Ana");
    // While the first server asks Telegram, the directory moves the group to the second (its server not yet told).
    const code = (await two.call("telegram_link_code")).structuredContent;
    state.telegram.onGetChat = async (id) => {
      if (id !== String(chat.id)) return;
      state.telegram.onGetChat = null;
      await directory(env).redeemTelegram(code.code, id, true);
    };
    expect((await one.call("telegram_pins")).structuredContent.pins).toEqual([]);
    expect((await one.call("telegram_chats")).structuredContent.chats).toEqual([]);
  });

  it("unlinks a group the bot left, and drops one Telegram refuses", async () => {
    const { call } = await server();
    const left = group("Left");
    const refused = group("Refused");
    await link(call, left);
    await link(call, refused);
    await pin(left, 1, "x");
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat: left, from: ana, date: nowS(), old_chat_member: { status: "member" }, new_chat_member: { status: "kicked", user: { id: 4242, is_bot: true } } } });
    expect(await directory(env).telegramGuild(String(left.id))).toBeNull();
    state.telegram.refuse.add(String(refused.id));
    expect((await call("telegram_chats")).structuredContent.chats).toEqual([]);
    expect(await directory(env).telegramGuild(String(refused.id))).toBeNull();
  });

  it("keeps a group that became a supergroup, with its old pins unlinked and new ones apart", async () => {
    const { call } = await server();
    const basic = group("Small", { basic: true });
    await link(call, basic);
    await pin(basic, 3, "Picnic Sunday");
    const to = Number(`-100${++chatSeq}`);
    const migrate = { update_id: ++updateSeq, message: { message_id: 50, date: 1, chat: basic, from: ana, migrate_to_chat_id: to } };
    await telegramUpdate(migrate);
    // Sent again (a retry): the same.
    await telegramUpdate(migrate);
    const sup = { id: to, type: "supergroup", title: "Small" };
    state.telegram.chats.set(String(to), sup);
    expect((await call("telegram_chats")).structuredContent.chats.map((c: any) => [c.chat_id, c.type])).toEqual([[String(to), "supergroup"]]);
    // The supergroup numbers messages afresh: its message 3 is another pin, and the old one has no link.
    await pin(sup, 3, "Picnic moved to Saturday");
    const pins = (await call("telegram_pins")).structuredContent.pins;
    expect(pins.map((p: any) => [p.chat_id, p.text, p.link ?? null])).toEqual([
      [String(to), "Picnic Sunday", null],
      [String(to), "Picnic moved to Saturday", `https://t.me/c/${String(to).slice(4)}/3`],
    ]);
  });

  it("finds a migration it missed, from Telegram's refusal of the old id", async () => {
    const { call } = await server();
    const basic = group("Small", { basic: true });
    await link(call, basic);
    await pin(basic, 3, "Picnic Sunday");
    const to = Number(`-100${++chatSeq}`);
    state.telegram.migrated.set(String(basic.id), String(to));
    state.telegram.chats.set(String(to), { id: to, type: "supergroup", title: "Small" });
    expect((await call("telegram_chats")).structuredContent.chats.map((c: any) => c.chat_id)).toEqual([String(to)]);
    expect(await directory(env).telegramGuild(String(to))).not.toBeNull();
    expect(await directory(env).telegramGuild(String(basic.id))).toBeNull();
    expect((await call("telegram_pins")).structuredContent.pins.map((p: any) => p.text)).toEqual(["Picnic Sunday"]);
  });

  it("a migration the server missed is followed by its next read, and told again changes nothing", async () => {
    const { g, call } = await server();
    const basic = group("Small", { basic: true });
    await link(call, basic);
    await pin(basic, 3, "Picnic Sunday");
    const to = Number(`-100${++chatSeq}`);
    state.telegram.chats.set(String(to), { id: to, type: "supergroup", title: "Small" });
    // The directory's step ran; the server's didn't (the hook failed, or an agent read in between).
    expect(await directory(env).telegramMigrated(String(basic.id), String(to))).toMatchObject({ guild: g, carried: false });
    expect((await call("telegram_chats")).structuredContent.chats.map((c: any) => [c.chat_id, c.linked_by])).toEqual([[String(to), "Ana (@ana)"]]);
    expect((await call("telegram_pins")).structuredContent.pins.map((p: any) => [p.chat_id, p.text])).toEqual([[String(to), "Picnic Sunday"]]);
    // Telegram sends the update again, and tells of it in the new supergroup too.
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 50, date: 1, chat: basic, from: ana, migrate_to_chat_id: to } });
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 1, date: 1, chat: { id: to, type: "supergroup", title: "Small" }, from: ana, migrate_from_chat_id: basic.id } });
    expect((await call("telegram_pins")).structuredContent.pins.map((p: any) => [p.chat_id, p.text])).toEqual([[String(to), "Picnic Sunday"]]);
  });

  it("keeps the link and pins of a group the bot is told it left just before the group became a supergroup", async () => {
    const { g, call } = await server();
    const basic = group("Small", { basic: true });
    await link(call, basic);
    await pin(basic, 3, "Picnic Sunday");
    const to = Number(`-100${++chatSeq}`);
    state.telegram.chats.set(String(to), { id: to, type: "supergroup", title: "Small" });
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat: basic, from: ana, date: nowS(), old_chat_member: { status: "member" }, new_chat_member: { status: "left", user: { id: 4242, is_bot: true } } } });
    // A read in between doesn't show the group, but keeps its pins.
    expect((await call("telegram_chats")).structuredContent.chats).toEqual([]);
    expect((await call("telegram_pins")).structuredContent.pins).toEqual([]);
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 1, date: 1, chat: { id: to, type: "supergroup", title: "Small" }, from: ana, migrate_from_chat_id: basic.id } });
    expect(await directory(env).telegramGuild(String(to))).toBe(g);
    expect((await call("telegram_chats")).structuredContent.chats.map((c: any) => [c.chat_id, c.title, c.linked_by])).toEqual([[String(to), "Small", "Ana (@ana)"]]);
    expect((await call("telegram_pins")).structuredContent.pins.map((p: any) => [p.chat_id, p.text])).toEqual([[String(to), "Picnic Sunday"]]);
  });

  it("a held group's pins a cursor passed are new to it once the group is followed as a supergroup", async () => {
    const { call } = await server();
    const other = group("Other");
    const basic = group("Small", { basic: true });
    await link(call, other);
    await link(call, basic);
    await pin(basic, 3, "Picnic Sunday");
    const start = (await call("telegram_pins")).structuredContent.pins.at(-1).seq - 1;
    // The bot is told it left; a read in between, with a newer pin elsewhere, moves the cursor past the held pin.
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat: basic, from: ana, date: nowS(), old_chat_member: { status: "member" }, new_chat_member: { status: "left", user: { id: 4242, is_bot: true } } } });
    await pin(other, 9, "Later");
    const gap = (await call("telegram_pins", { after: start })).structuredContent;
    expect(gap.pins.map((p: any) => p.text)).toEqual(["Later"]);
    // Then the migration: the held pin is numbered anew, so it's new to that cursor; a pin the old group's update brings
    // late goes there too; Telegram finding the old pin under its new id isn't another.
    const to = Number(`-100${++chatSeq}`);
    const sup = { id: to, type: "supergroup", title: "Small" };
    state.telegram.chats.set(String(to), { ...sup, pinned_message: { message_id: 1, date: 1_760_000_000, chat: sup, from: { id: 2, first_name: "Ben" }, text: "Picnic Sunday" } });
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 1, date: 1, chat: sup, from: ana, migrate_from_chat_id: basic.id } });
    await pin(basic, 4, "Bring blankets");
    const next = (await call("telegram_pins", { after: gap.next_after })).structuredContent;
    expect(next.pins.map((p: any) => [p.chat_id, p.text, p.link ?? null])).toEqual([[String(to), "Picnic Sunday", null], [String(to), "Bring blankets", null]]);
    expect(next.pins.some((p: any) => p.text === "Later")).toBe(false);
  });

  it("keeps the pins of a group Telegram refuses for 10 minutes, unshown", async () => {
    const { g, call } = await server();
    const chat = group("Refused");
    await link(call, chat);
    await pin(chat, 1, "Plans");
    state.telegram.refuse.add(String(chat.id));
    expect((await call("telegram_chats")).structuredContent.chats).toEqual([]);
    expect(await runInDurableObject(guild(env, g), (_o, ctx) => ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM tg_pins").one().n)).toBe(1);
  });

  it("doesn't carry a link the bot's leaving ended once it's added again, or after 10 minutes", async () => {
    const { g, call } = await server();
    const left = (status: string, chat: { id: number; type: string; title: string }, old = "member") =>
      telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat, from: ana, date: nowS(), old_chat_member: { status: old }, new_chat_member: { status, user: { id: 4242, is_bot: true } } } });
    const migrate = (from: number) => {
      const to = Number(`-100${++chatSeq}`);
      state.telegram.chats.set(String(to), { id: to, type: "supergroup", title: "S" });
      return telegramUpdate({ update_id: ++updateSeq, message: { message_id: 1, date: 1, chat: { id: to, type: "supergroup", title: "S" }, from: ana, migrate_from_chat_id: from } }).then(() => to);
    };
    // Removed, then added again (not linked), then upgraded: not linked.
    const a = group("A", { basic: true });
    await link(call, a);
    await pin(a, 1, "old");
    await left("kicked", a);
    await left("member", a, "left");
    const aTo = await migrate(a.id);
    expect(await directory(env).telegramGuild(String(aTo))).toBeNull();
    // Removed more than 10 minutes before the upgrade: not linked, and its pins go.
    const b = group("B", { basic: true });
    await link(call, b);
    await pin(b, 1, "old");
    await left("left", b);
    await runInDurableObject(directory(env), (_o, ctx) => {
      ctx.storage.sql.exec("UPDATE tg_gone SET ms = ? WHERE chat = ?", Date.now() - 11 * 60_000, String(b.id));
    });
    const bTo = await migrate(b.id);
    expect(await directory(env).telegramGuild(String(bTo))).toBeNull();
    expect((await call("telegram_chats")).structuredContent.chats).toEqual([]);
    expect(await runInDurableObject(guild(env, g), (_o, ctx) => ctx.storage.sql.exec("SELECT COUNT(*) AS n FROM tg_pins").one().n)).toBe(0);
  });

  it("a removal Telegram tells of late doesn't end a newer link", async () => {
    const { g, call } = await server();
    const chat = group("Again");
    await link(call, chat);
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat, from: ana, date: nowS() - 3600, old_chat_member: { status: "member" }, new_chat_member: { status: "kicked", user: { id: 4242, is_bot: true } } } });
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(g);
    expect((await call("telegram_chats")).structuredContent.chats.map((c: any) => c.title)).toEqual(["Again"]);
  });

  it("a supergroup linked already keeps its own link when a basic group becomes it", async () => {
    const one = await server();
    const two = await server();
    const basic = group("Small", { basic: true });
    await link(one.call, basic);
    const sup = group("Big");
    await link(two.call, sup);
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 50, date: 1, chat: basic, from: ana, migrate_to_chat_id: sup.id } });
    expect(await directory(env).telegramGuild(String(sup.id))).toBe(two.g);
    expect((await one.call("telegram_chats")).structuredContent.chats).toEqual([]);
  });

  it("renames a group, and drops one Telegram no longer knows", async () => {
    const { call } = await server();
    const chat = group("Old name");
    const lost = group("Lost");
    await link(call, chat);
    await link(call, lost);
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 7, date: 1, chat: { ...chat, title: "New name" }, from: ana, new_chat_title: "New name" } });
    state.telegram.chats.delete(String(lost.id));
    state.telegram.chats.set(String(chat.id), { ...chat, title: "New name" });
    expect((await call("telegram_chats")).structuredContent.chats.map((c: any) => c.title)).toEqual(["New name"]);
    expect(await directory(env).telegramGuild(String(lost.id))).toBeNull();
  });

  it("a group's cursor, and what was missed, are its own", async () => {
    const { g, call } = await server();
    const a = group("A");
    const b = group("B");
    await link(call, a);
    await link(call, b);
    await pin(a, 1, "a1");
    await pin(b, 1, "b1");
    // Filtered to A, the cursor is A's: B's pin after it isn't what it says was read.
    const onlyA = (await call("telegram_pins", { chat_id: String(a.id) })).structuredContent;
    const all = (await call("telegram_pins")).structuredContent;
    expect(onlyA.next_after).toBeLessThan(all.next_after);
    // B overflowing its 200 isn't A's news.
    const face = { id: String(b.id), title: "B", type: "supergroup", username: null };
    for (let i = 2; i <= 205; i++) await guild(env, g).telegramPin(g, face, { message_id: i, pinned_ms: Date.now() + i, pinned_by: null, author: null, sent_ms: null, text: `b${i}` });
    expect((await call("telegram_pins", { after: 0, chat_id: String(a.id) })).structuredContent.missed).toBeUndefined();
    expect((await call("telegram_pins", { after: 0, chat_id: String(b.id) })).structuredContent.missed).toBe(true);
  });

  it("a pin found, then pinned again later, is new; an older pin sent late changes nothing", async () => {
    const { call } = await server();
    const chat = group("Ski trip", { pinned: "Cabin booked" });
    await link(call, chat);
    const first = (await call("telegram_pins")).structuredContent;
    // Pinned again a minute after it was found (unpinned in between).
    const later = Math.floor(Date.now() / 1000) + 60;
    await pin(chat, 5, "Cabin booked", later);
    const again = (await call("telegram_pins", { after: first.next_after })).structuredContent;
    expect(again.pins.map((p: any) => [p.message_id, p.pinned_at])).toEqual([[5, new Date(later * 1000).toISOString()]]);
    // An older pin of it, sent late: nothing new, and the time stays.
    await pin(chat, 5, "Cabin booked", later - 600);
    expect((await call("telegram_pins", { after: again.next_after })).structuredContent.pins).toEqual([]);
    expect((await call("telegram_pins")).structuredContent.pins[0].pinned_at).toBe(new Date(later * 1000).toISOString());
  });

  it("keeps the newest 200 pins of a group", async () => {
    const { g, call } = await server();
    const chat = group("Busy");
    await link(call, chat);
    const face = { id: String(chat.id), title: "Busy", type: "supergroup", username: null };
    for (let i = 1; i <= 205; i++) await guild(env, g).telegramPin(g, face, { message_id: i, pinned_ms: i * 1000, pinned_by: null, author: null, sent_ms: null, text: `p${i}` });
    const chats = (await call("telegram_chats")).structuredContent.chats;
    expect(chats[0].pins).toBe(200);
    const page = (await call("telegram_pins", { after: 0, limit: 1 })).structuredContent;
    expect(page.pins[0].text).toBe("p6");
    // Read from before the ones let go: it says it missed some; from after them, it doesn't.
    expect(page.missed).toBe(true);
    expect((await call("telegram_pins", { after: page.next_after })).structuredContent.missed).toBeUndefined();
  });

  it("greets a group it's added to, once, and says how in private", async () => {
    const chat = group("New");
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat, from: ana, date: nowS(), old_chat_member: { status: "left" }, new_chat_member: { status: "member", user: { id: 4242, is_bot: true } } } });
    expect(state.telegram.sent.at(-1)).toMatchObject({ chat_id: String(chat.id), text: expect.stringContaining(`/link@${TG_BOT} <code>`) });
    // Added to a group that's linked already: no greeting.
    const { call } = await server();
    const linked = group("Linked");
    await link(call, linked);
    const sentBefore = state.telegram.sent.length;
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat: linked, from: ana, date: nowS(), old_chat_member: { status: "left" }, new_chat_member: { status: "member", user: { id: 4242, is_bot: true } } } });
    expect(state.telegram.sent.length).toBe(sentBefore);
    // Made an admin there: no second greeting.
    const greeted = state.telegram.sent.length;
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat, from: ana, date: nowS(), old_chat_member: { status: "member" }, new_chat_member: { status: "administrator", user: { id: 4242, is_bot: true } } } });
    expect(state.telegram.sent.length).toBe(greeted);
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 1, date: 1, chat: { id: 1, type: "private", first_name: "Ana" }, from: ana, text: "/start" } });
    expect(state.telegram.sent.at(-1)).toMatchObject({ chat_id: "1", text: expect.stringContaining("link code") });
    // Anything else is ignored.
    const before = state.telegram.sent.length;
    expect(await (await send(chat, "hello everyone")).json()).toEqual({ ignored: true });
    expect(state.telegram.sent.length).toBe(before);
  });

  it("lists its tools to nest's connector, and serves only the app's agents", async () => {
    const listed = (await (await mcp(await identity({ sub: "nest:connector", aud: `${BOT}/mcp/telegram` }), "tools/list", {}, "/mcp/telegram")).json()) as any;
    expect(listed.result.tools.map((t: any) => [t.name, t.annotations.readOnlyHint])).toEqual([["telegram_pins", true], ["telegram_chats", true], ["telegram_link_code", false]]);
    // A token for another of the bot's servers isn't one for this.
    expect((await mcp(await identity({ sub: "nest:connector", aud: `${BOT}/mcp` }), "tools/list", {}, "/mcp/telegram")).status).toBe(401);
    expect((await mcp(await identity({ sub: "agt_x", client: "cli_other", owner: "cli_other", labels: { app: "discord", guild: "1", name: "x" }, aud: `${BOT}/mcp/telegram` }), "tools/call", { name: "telegram_pins", arguments: {} }, "/mcp/telegram")).status).toBe(403);
  });

  it("serves the Telegram tools only at /mcp/telegram", async () => {
    const { g } = await server();
    const row = (await guild(env, g).list(g)).find((a) => a.name === "Planner")!;
    for (const path of ["/mcp", "/mcp/server", "/mcp/agents"]) {
      const token = await identity({ sub: row.agent_id, labels: { app: "discord", guild: g, name: "Planner" }, aud: `${BOT}${path}` });
      const body = (await (await mcp(token, "tools/call", { name: "telegram_link_code", arguments: {} }, path)).json()) as any;
      expect(body.result).toMatchObject({ isError: true, content: [{ text: "no tool telegram_link_code" }] });
    }
  });
});
