import { describe, expect, it } from "vitest";
import { everyoneCanView, PERM } from "../../src/discord";
import { allowedMentions, avatarProblem, inboxText, isSilent, nameProblem, readableMentions, roleMentions, senderLabel, splitMessage } from "../../src/format";

describe("names", () => {
  it("takes plain names and refuses ones Discord or nest would", () => {
    expect(nameProblem("Scout")).toBeNull();
    expect(nameProblem("code-bot 2")).toBeNull();
    expect(nameProblem("Sphere")).toBeNull();
    expect(nameProblem("x")).not.toBeNull();
    expect(nameProblem(" lead")).not.toBeNull();
    expect(nameProblem("two  spaces")).not.toBeNull();
    expect(nameProblem("MyDiscordBot")).not.toBeNull();
    expect(nameProblem("clyde")).not.toBeNull();
    expect(nameProblem("everyone")).not.toBeNull();
    expect(nameProblem("a".repeat(33))).not.toBeNull();
    expect(nameProblem("emoji🙂")).not.toBeNull();
  });

  it("takes only https avatars", () => {
    expect(avatarProblem("https://cdn.example.com/a.png")).toBeNull();
    expect(avatarProblem("http://cdn.example.com/a.png")).not.toBeNull();
    expect(avatarProblem("not a url")).not.toBeNull();
  });

  it("makes a sender label nest accepts out of any username", () => {
    const ok = /^[A-Za-z0-9][A-Za-z0-9 ._/@+-]{0,63}$/;
    for (const u of ["alice", "Bob 🙂", "名前", "x".repeat(80), "agt_sneaky", "me_cli_x", "<script>", "SBX_1"]) {
      const l = senderLabel(u);
      expect(l).toMatch(ok);
      expect(l).not.toMatch(/(agt|cli|sbx|hst)_/i);
    }
    expect(senderLabel("alice")).toBe("discord/alice");
  });
});

describe("mentions", () => {
  const agents = [{ name: "Scout", role_id: "11" }, { name: "Scribe", role_id: "22" }];

  it("finds role mentions once each, and writes agents' as @Name for the model", () => {
    expect(roleMentions("<@&11> hi <@&33> and <@&11>")).toEqual(["11", "33"]);
    expect(readableMentions("<@&11> ask <@&22>, not <@&33>", agents)).toBe("@Scout ask @Scribe, not <@&33>");
  });

  it("lets agent posts ping users and other agents, never everyone or other roles", () => {
    expect(allowedMentions("hey <@5> and <@&22> and <@&99> @everyone", ["11", "22"])).toEqual({ parse: ["users"], roles: ["22"] });
  });
});

describe("inboxText", () => {
  it("says where, who and what, with the reply it answers and its attachments", () => {
    const text = inboxText(
      {
        id: "1583741298278400000", channel_id: "50", author: { id: "7", username: "alice", global_name: "Alice" }, content: "<@&11> what's this?", mention_roles: ["11"],
        attachments: [{ id: "1", filename: "a.png", url: "https://cdn/a.png", content_type: "image/png" }],
      },
      { channelName: "general", agents: [{ name: "Scout", role_id: "11" }], repliedTo: { author: "Scout (agent)", content: "an earlier\nanswer" } },
    );
    expect(text).toBe(
      [
        "[Discord] #general (channel 50) · message 1583741298278400000 · Sat 2026-12-19 07:02 UTC · from Alice (@alice, mention as <@7>)",
        '↪ replying to Scout (agent): "an earlier answer"',
        "@Scout what's this?",
        "Attachments: a.png (image/png) (open_attachments with channel 50 and message 1583741298278400000 shows pictures and text files)",
      ].join("\n"),
    );
  });
});

describe("inboxText with a voice message", () => {
  it("puts the transcript in place of the text, and lists the other attachments without the voice note", () => {
    const m = {
      id: "901", channel_id: "50", author: { id: "7", username: "alice", global_name: "Alice" }, content: "", flags: 1 << 13,
      attachments: [
        { id: "v", filename: "voice-message.ogg", url: "https://cdn.discordapp.com/v.ogg", content_type: "audio/ogg", duration_secs: 42 },
        { id: "n", filename: "notes.txt", url: "https://cdn.discordapp.com/n.txt", content_type: "text/plain; charset=utf-8", size: 2048 },
      ],
    };
    expect(inboxText(m, { channelName: "general", agents: [], voice: "[voice message, 0:42, auto-transcribed] hello there" }).split("\n")).toEqual([
      "[Discord] #general (channel 50) · message 901 · Thu 2015-01-01 00:00 UTC · from Alice (@alice, mention as <@7>)",
      "[voice message, 0:42, auto-transcribed] hello there",
      "Attachments: notes.txt (text/plain, 2 KB) (open_attachments with channel 50 and message 901 shows pictures and text files)",
    ]);
  });
});

describe("splitMessage", () => {
  it("keeps short text whole and splits long text at paragraphs within the limit", () => {
    expect(splitMessage("hi")).toEqual(["hi"]);
    const para = "word ".repeat(150).trim();
    const parts = splitMessage([para, para, para].join("\n\n"), 2000);
    expect(parts.length).toBe(2);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(2000);
    expect(parts.join(" ").replace(/\s+/g, " ")).toBe([para, para, para].join(" "));
  });

  it("closes a code fence at a split and reopens it with its language", () => {
    const code = Array.from({ length: 200 }, (_, i) => `line ${i} of the program`).join("\n");
    const parts = splitMessage(`Here:\n\`\`\`ts\n${code}\n\`\`\`\nDone.`, 1000);
    expect(parts.length).toBeGreaterThan(2);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(1000);
      expect((p.match(/^```/gm) ?? []).length % 2).toBe(0);
    }
    expect(parts[1]!.startsWith("```ts\n")).toBe(true);
  });

  it("splits a long unbroken string hard", () => {
    const parts = splitMessage("x".repeat(4500), 2000);
    expect(parts.map((p) => p.length).reduce((a, b) => a + b)).toBe(4500);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(2000);
  });
});

describe("isSilent", () => {
  it("is true for nothing and for NO_REPLY only", () => {
    expect(isSilent(undefined)).toBe(true);
    expect(isSilent("  ")).toBe(true);
    expect(isSilent("NO_REPLY")).toBe(true);
    expect(isSilent("no_reply.")).toBe(true);
    expect(isSilent("NO_REPLY but actually")).toBe(false);
  });
});

describe("everyoneCanView", () => {
  const view = PERM.VIEW_CHANNEL;
  it("applies the channel's @everyone overwrite to the role's permissions", () => {
    expect(everyoneCanView("1", view, { id: "c", type: 0 })).toBe(true);
    expect(everyoneCanView("1", view, { id: "c", type: 0, permission_overwrites: [{ id: "1", type: 0, allow: "0", deny: String(view) }] })).toBe(false);
    expect(everyoneCanView("1", 0n, { id: "c", type: 0, permission_overwrites: [{ id: "1", type: 0, allow: String(view), deny: "0" }] })).toBe(true);
    // Another role's overwrite doesn't count.
    expect(everyoneCanView("1", view, { id: "c", type: 0, permission_overwrites: [{ id: "2", type: 0, allow: "0", deny: String(view) }] })).toBe(true);
  });
});
