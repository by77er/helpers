// Pure text work between Discord and nest: agent names, sender labels, the text an agent's inbox gets for
// a message, and splitting what an agent says into messages Discord takes.

import { type Message, MAX_CONTENT } from "./discord";
import { describeAttachment, voiceNote } from "./media";

/**
 * An agent's name: its role's name, its webhook username and its `name` label. 2-32 characters of
 * letters, digits, spaces, `_` and `-`, starting with a letter or digit. Discord refuses webhook usernames
 * containing "discord" or "clyde", or that are "everyone" or "here".
 */
export function nameProblem(name: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]{1,31}$/.test(name)) return "names are 2-32 letters, digits, spaces, _ or -, starting with a letter or digit";
  if (/\s{2,}|\s$/.test(name)) return "names can't end in a space or have two in a row";
  if (/discord|clyde/i.test(name)) return 'names can\'t contain "discord" or "clyde"';
  if (/^(everyone|here)$/i.test(name)) return 'an agent can\'t be called "everyone" or "here"';
  return null;
}

/** An avatar URL Discord can fetch: https, at most 512 characters. */
export function avatarProblem(url: string): string | null {
  if (url.length > 512) return "the avatar URL is too long";
  try {
    if (new URL(url).protocol !== "https:") return "the avatar URL must be https";
  } catch {
    return "the avatar isn't a URL";
  }
  return null;
}

/**
 * The `from` label nest shows the model for a Discord user's message (nest's inbox senders: 1-64 letters,
 * digits, spaces and `. _ / @ + -`, starting with a letter or digit, never a principal's id).
 */
export function senderLabel(username: string): string {
  return `discord/${labelPart(username, 48) || "user"}`;
}

/** The label for another agent's message, relayed to an agent it pinged. */
export function agentLabel(name: string): string {
  return `discord-agent/${labelPart(name, 40)}`;
}

/** Characters nest takes in a label, and no principal id's prefix anywhere (nest refuses `agt_`, `cli_`, …). */
function labelPart(s: string, max: number): string {
  return s.replace(/[^A-Za-z0-9 ._@+-]/g, "_").replace(/(agt|cli|sbx|hst)_/gi, "$1-").slice(0, max);
}

export interface AgentRef {
  name: string;
  role_id: string | null;
}

/** Role mentions (`<@&id>`) in `content`, in order, each once. */
export function roleMentions(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(/<@&(\d{1,25})>/g)) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

/** `content` with every agent's role mention written as `@Name`, so the model reads who was pinged. */
export function readableMentions(content: string, agents: AgentRef[]): string {
  return content.replace(/<@&(\d{1,25})>/g, (all, id: string) => {
    const a = agents.find((x) => x.role_id === id);
    return a ? `@${a.name}` : all;
  });
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** When a message was sent, from its id (a snowflake: milliseconds since 2015 in its top bits), as `Sat 2026-12-19 07:02 UTC`. */
export function sentAt(id: string): string | null {
  if (!/^\d{1,25}$/.test(id)) return null;
  const d = new Date(Number((BigInt(id) >> 22n) + 1420070400000n));
  return `${DAYS[d.getUTCDay()]} ${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** What an agent's inbox gets for a message it was pinged in or that replied to it. */
export function inboxText(
  m: Message,
  o: {
    channelName: string | null; agents: AgentRef[]; repliedTo?: { author: string; content: string } | null; fromAgent?: string; home?: boolean;
    /** A voice note's line: its transcript, or why there's none. */
    voice?: string | null;
  },
): string {
  const who = o.fromAgent
    ? `agent ${o.fromAgent}`
    : `${m.member?.nick ?? m.author.global_name ?? m.author.username} (@${m.author.username}, mention as <@${m.author.id}>)`;
  const where = o.channelName ? `#${o.channelName}` : "a channel";
  const at = sentAt(m.id);
  const lines = [`[Discord] ${where} (channel ${m.channel_id})${o.home ? " · your home channel" : ""} · message ${m.id}${at ? ` · ${at}` : ""} · from ${who}`];
  if (o.repliedTo) lines.push(`↪ replying to ${o.repliedTo.author}: "${clip(o.repliedTo.content.replace(/\s+/g, " "), 300)}"`);
  const content = readableMentions(m.content, o.agents);
  if (content || !o.voice) lines.push(content || "(no text)");
  if (o.voice) lines.push(o.voice);
  // The voice note is its line above; the rest are opened with open_attachments (pictures, text files).
  const voiceId = voiceNote(m)?.id;
  const files = (m.attachments ?? []).filter((f) => f.id !== voiceId);
  if (files.length) {
    const shown = files.slice(0, 10).map(describeAttachment).join(" · ");
    lines.push(`Attachments: ${shown}${files.length > 10 ? ` and ${files.length - 10} more` : ""} (open_attachments with channel ${m.channel_id} and message ${m.id} shows pictures and text files)`);
  }
  return lines.join("\n");
}

/** A turn's last text that means "say nothing". */
export function isSilent(text: string | undefined): boolean {
  const t = (text ?? "").trim();
  return t === "" || /^NO_REPLY\.?$/i.test(t);
}

/**
 * `text` as Discord messages of at most `max` characters: split at a paragraph, else a line, else a space,
 * else hard. A code fence open at a split is closed there and reopened in the next part.
 */
export function splitMessage(text: string, max = MAX_CONTENT): string[] {
  const out: string[] = [];
  let rest = text.trim();
  let reopen = "";
  while (rest.length > 0) {
    rest = reopen + rest;
    reopen = "";
    if (rest.length <= max) {
      out.push(rest);
      break;
    }
    // Room for a closing fence.
    const room = max - 4;
    let cut = rest.lastIndexOf("\n\n", room);
    if (cut < room / 2) cut = rest.lastIndexOf("\n", room);
    if (cut < room / 2) cut = rest.lastIndexOf(" ", room);
    if (cut < room / 2) cut = room;
    let part = rest.slice(0, cut).trimEnd();
    const fences = part.match(/^```.*$/gm) ?? [];
    if (fences.length % 2 === 1) {
      const lang = fences[fences.length - 1]!.slice(3).trim();
      part += "\n```";
      reopen = `\`\`\`${lang}\n`;
    }
    out.push(part);
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  return out.filter((p) => p.trim() !== "" && p.trim() !== "```");
}

/** Agent posts ping users and other agents' roles, never @everyone, @here or other roles. */
export function allowedMentions(content: string, agentRoles: string[]): { parse: string[]; roles: string[] } {
  return { parse: ["users"], roles: roleMentions(content).filter((r) => agentRoles.includes(r)).slice(0, 100) };
}
