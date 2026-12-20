// What the Telegram bot makes of an update (src/telegram.ts): pins, link commands, the bot added or removed.

import { describe, expect, it } from "vitest";
import { describe as text, interpret, MAX_PIN_TEXT, messageLink } from "../../src/telegram";

const chat = { id: -1001, type: "supergroup" as const, title: "Trip" };
const msg = (o: Record<string, unknown>) => ({ update_id: 1, message: { message_id: 9, date: 100, chat, from: { id: 1, first_name: "Ana", last_name: "Li", username: "ana" }, ...o } });

describe("interpret", () => {
  it("reads a pin, with who pinned it and who wrote it", () => {
    const ev = interpret(msg({ pinned_message: { message_id: 3, date: 50, chat, from: { id: 2, first_name: "Ben" }, text: "Dinner at 7" } }), "pins_bot");
    expect(ev).toEqual({
      kind: "pin", chat: { id: "-1001", title: "Trip", type: "supergroup", username: null },
      pin: { message_id: 3, pinned_ms: 100_000, pinned_by: "Ana Li (@ana)", author: "Ben", sent_ms: 50_000, text: "Dinner at 7" },
    });
  });

  it("names a pin made as a chat by the chat, not Telegram's stand-in bot", () => {
    const ev = interpret(msg({ from: { id: 1087968824, first_name: "Group", username: "GroupAnonymousBot" }, sender_chat: chat, pinned_message: { message_id: 3, date: 50, chat, sender_chat: chat, text: "x" } }), "b");
    expect(ev).toMatchObject({ pin: { pinned_by: "Trip", author: "Trip" } });
  });

  it("takes /link only when it's addressed to this bot, or to no bot", () => {
    expect(interpret(msg({ text: "/link@Pins_Bot abc123" }), "pins_bot")).toMatchObject({ kind: "link", code: "ABC123", by: "Ana Li (@ana)" });
    expect(interpret(msg({ text: "/link abc123" }), "pins_bot")).toMatchObject({ kind: "link", code: "ABC123" });
    expect(interpret(msg({ text: "/link@other_bot abc123" }), "pins_bot")).toBeNull();
    expect(interpret(msg({ text: "/link@pins_bot" }), "pins_bot")).toMatchObject({ kind: "link_here" });
    expect(interpret(msg({ text: "/link a b" }), "pins_bot")).toBeNull();
    expect(interpret(msg({ text: "/linked abc" }), "pins_bot")).toBeNull();
    expect(interpret(msg({ text: "please /link abc" }), "pins_bot")).toBeNull();
  });

  it("sees the bot added, removed, a group migrated or renamed, and ignores the rest", () => {
    const member = (status: string, type = "group") => ({ update_id: 1, my_chat_member: { chat: { ...chat, type }, from: { id: 1 }, date: 1, new_chat_member: { status, user: { id: 9 } } } });
    expect(interpret(member("kicked") as any, "b")).toEqual({ kind: "gone", chat_id: "-1001", at_ms: 1000 });
    expect(interpret(member("left") as any, "b")).toEqual({ kind: "gone", chat_id: "-1001", at_ms: 1000 });
    expect(interpret(member("administrator") as any, "b")).toEqual({ kind: "added", chat_id: "-1001" });
    expect(interpret(member("member", "channel") as any, "b")).toBeNull();
    expect(interpret(msg({ migrate_to_chat_id: -1002 }), "b")).toEqual({ kind: "migrated", from: "-1001", to: "-1002" });
    expect(interpret(msg({ migrate_from_chat_id: -5 }), "b")).toEqual({ kind: "migrated", from: "-5", to: "-1001" });
    expect(interpret(member("member", "group") as any, "b")).toEqual({ kind: "added", chat_id: "-1001" });
    expect(interpret({ ...member("administrator"), my_chat_member: { ...member("administrator").my_chat_member, old_chat_member: { status: "member" } } } as any, "b")).toBeNull();
    expect(interpret(msg({ new_chat_title: "Trip 2" }), "b")).toMatchObject({ kind: "title" });
    expect(interpret(msg({ text: "hello" }), "b")).toBeNull();
    expect(interpret({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: 5, type: "private" }, text: "/start" } }, "b")).toEqual({ kind: "start", chat_id: "5" });
    expect(interpret({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: 5, type: "channel" }, pinned_message: { message_id: 1, date: 1, chat } } } as any, "b")).toBeNull();
  });
});

describe("describe", () => {
  const base = { message_id: 1, date: 1, chat };
  it("names what a message carries, with its text", () => {
    expect(text({ ...base, photo: [{}], caption: "Venue" })).toBe("[photo]\nVenue");
    expect(text({ ...base, poll: { question: "When?", options: [{ text: "Fri" }, { text: "Sat" }] } })).toBe("[poll: When? (Fri / Sat)]");
    expect(text({ ...base, venue: { title: "Luigi's", address: "1 Main St" }, location: { latitude: 1, longitude: 2 } })).toBe("[place: Luigi's, 1 Main St]");
    expect(text({ ...base, document: { file_name: "itinerary.pdf" } })).toBe("[file: itinerary.pdf]");
    expect(text({ ...base })).toBe("(no text)");
    expect(text({ ...base, date: 0 })).toMatch(/can't read/);
    expect(text({ ...base, text: "x".repeat(MAX_PIN_TEXT + 10) })).toHaveLength(MAX_PIN_TEXT + 1);
  });

  it("links public groups by name and private supergroups by number", () => {
    expect(messageLink({ id: "-1001", username: "trip" }, 5)).toBe("https://t.me/trip/5");
    expect(messageLink({ id: "-100123456", username: null }, 5)).toBe("https://t.me/c/123456/5");
    expect(messageLink({ id: "-4567", username: null }, 5)).toBeNull();
  });
});
