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

    // At most 5 waiting (the expired one no longer counts).
    for (let i = 0; i < 5; i++) expect((await call("telegram_link_code")).isError).toBeFalsy();
    expect((await call("telegram_link_code")).isError).toBe(true);
  });

  it("keeps each server to its own groups, and moves a group linked again", async () => {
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

    // Linked to the second server: the first loses it and its pins.
    await link(two.call, chat);
    expect((await one.call("telegram_chats")).structuredContent.chats).toEqual([]);
    expect((await one.call("telegram_pins")).structuredContent.pins).toEqual([]);
    expect((await two.call("telegram_chats")).structuredContent.chats.map((c: any) => c.title)).toEqual(["Trip"]);

    // A pin reaching a server the group isn't linked to (the link moved while it was on its way) is dropped there.
    expect(await guild(env, one.g).telegramPin(one.g, { id: String(chat.id), title: "Trip", type: "supergroup", username: null }, { message_id: 77, pinned_ms: 1, pinned_by: null, author: null, sent_ms: null, text: "late" })).toBe(false);
    expect((await one.call("telegram_pins")).structuredContent.pins).toEqual([]);
  });

  it("drops a group Telegram refuses only from the server it's linked to", async () => {
    const one = await server();
    const two = await server();
    const chat = group("Moving");
    await link(one.call, chat);
    // Linked to the second server, and the first not yet told: Telegram then refuses the bot the group.
    const code = (await two.call("telegram_link_code")).structuredContent;
    expect(await directory(env).redeemTelegram(code.code, String(chat.id))).toEqual({ guild: two.g, previous: one.g });
    state.telegram.refuse.add(String(chat.id));
    expect((await one.call("telegram_chats")).structuredContent.chats).toEqual([]);
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(two.g);
    // The first server's refresh, had it begun before the move, unlinks only its own link.
    expect(await directory(env).telegramGone(String(chat.id), one.g)).toBeNull();
    expect(await directory(env).telegramGuild(String(chat.id))).toBe(two.g);
  });

  it("unlinks a group the bot left, keeps a migrated group's link, and drops one Telegram refuses", async () => {
    const { call } = await server();
    const left = group("Left");
    const basic = group("Small", { basic: true });
    const refused = group("Refused");
    await link(call, left);
    await link(call, basic);
    await link(call, refused);
    await pin(left, 1, "x");
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat: left, from: ana, date: 1, new_chat_member: { status: "kicked", user: { id: 4242, is_bot: true } } } });
    expect(await directory(env).telegramGuild(String(left.id))).toBeNull();

    // A basic group becomes a supergroup: Telegram says so in the old chat; the link and pins follow.
    await pin(basic, 3, "Picnic Sunday");
    const to = Number(`-100${++chatSeq}`);
    await telegramUpdate({ update_id: ++updateSeq, message: { message_id: 50, date: 1, chat: basic, from: ana, migrate_to_chat_id: to } });
    state.telegram.chats.set(String(to), { id: to, type: "supergroup", title: "Small" });
    state.telegram.refuse.add(String(refused.id));
    const chats = (await call("telegram_chats")).structuredContent.chats;
    expect(chats.map((c: any) => [c.chat_id, c.type])).toEqual([[String(to), "supergroup"]]);
    expect((await call("telegram_pins")).structuredContent.pins).toEqual([expect.objectContaining({ chat_id: String(to), text: "Picnic Sunday", link: `https://t.me/c/${String(to).slice(4)}/3` })]);
    expect(await directory(env).telegramGuild(String(refused.id))).toBeNull();
  });

  it("greets a group it's added to, and says how in private", async () => {
    const chat = group("New");
    await telegramUpdate({ update_id: ++updateSeq, my_chat_member: { chat, from: ana, date: 1, new_chat_member: { status: "member", user: { id: 4242, is_bot: true } } } });
    expect(state.telegram.sent.at(-1)).toMatchObject({ chat_id: String(chat.id), text: expect.stringContaining(`/link@${TG_BOT} <code>`) });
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
});
