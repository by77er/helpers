// Telegram: a bot in people's group chats that keeps what they pin, for a Discord server's agents to read. Telegram
// posts each update to POST /hooks/telegram (src/worker.ts), with the secret setWebhook was given. A group is linked
// to one Discord server by a code an agent there asks for (`telegram_link_code`) and someone sends in the group
// (`/link@<bot> <code>`). The agents read through /mcp/telegram, a connection the server's admins add on the
// dashboard (the "Telegram pins" preset). The bot can stay in privacy mode: it needs only service messages (pins)
// and commands addressed to it, which Telegram sends a privacy-mode bot.

export const TELEGRAM_API = "https://api.telegram.org";

/** How long a link code works. */
export const LINK_CODE_MS = 60 * 60 * 1000;
/** The longest pinned text kept. */
export const MAX_PIN_TEXT = 3000;

export class TelegramError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The supergroup a basic group became, when Telegram refuses the old id for that. */
    readonly migrateTo?: string,
  ) {
    super(message);
  }
}

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
  pinned_message?: TgMessage;
}

export interface TgMessage {
  message_id: number;
  /** 0 for a message the bot can't read (Telegram's InaccessibleMessage). */
  date: number;
  chat: TgChat;
  from?: TgUser;
  sender_chat?: TgChat;
  text?: string;
  caption?: string;
  pinned_message?: TgMessage;
  migrate_to_chat_id?: number;
  migrate_from_chat_id?: number;
  new_chat_title?: string;
  photo?: unknown[];
  video?: unknown;
  animation?: unknown;
  audio?: { title?: string };
  voice?: unknown;
  video_note?: unknown;
  document?: { file_name?: string };
  sticker?: { emoji?: string };
  poll?: { question?: string; options?: { text?: string }[] };
  location?: { latitude?: number; longitude?: number };
  venue?: { title?: string; address?: string };
  contact?: { first_name?: string; phone_number?: string };
  forward_origin?: unknown;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  my_chat_member?: { chat: TgChat; from: TgUser; date: number; old_chat_member?: { status: string }; new_chat_member: { status: string; user: TgUser } };
}

/** A pinned message, as the guild keeps it. */
export interface Pin {
  message_id: number;
  /** When it was pinned (the pin's service message), or null when the bot only found it pinned. */
  pinned_ms: number | null;
  pinned_by: string | null;
  author: string | null;
  sent_ms: number | null;
  text: string;
}

/** A linked chat's face: what the agents are shown of it. */
export interface ChatFace {
  id: string;
  title: string;
  type: string;
  username: string | null;
}

/** What one update asks of the bot. */
export type Event =
  | { kind: "pin"; chat: ChatFace; pin: Pin }
  | { kind: "link"; chat: ChatFace; code: string; by: string; message_id: number; from_id: number | null; anonymous_admin: boolean }
  | { kind: "link_here"; chat_id: string; message_id: number }
  | { kind: "start"; chat_id: string }
  | { kind: "added"; chat_id: string }
  | { kind: "gone"; chat_id: string; at_ms: number }
  | { kind: "migrated"; from: string; to: string }
  | { kind: "title"; chat: ChatFace };

const GROUPS = new Set(["group", "supergroup"]);

/** A person's name as Telegram shows it, with their @username. */
export function nameOf(u: TgUser | undefined, chat?: TgChat): string | null {
  // Posted as a chat (an anonymous admin, as the group; a linked channel): `from` is Telegram's stand-in bot.
  if (chat) return chat.title ?? chat.username ?? null;
  if (!u) return null;
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ") || "someone";
  return u.username ? `${name} (@${u.username})` : name;
}

export const faceOf = (c: TgChat): ChatFace => ({ id: String(c.id), title: (c.title ?? c.first_name ?? String(c.id)).slice(0, 200), type: c.type, username: c.username ?? null });

/** A message's text, with what else it carries named in brackets. */
export function describe(m: TgMessage): string {
  if (m.date === 0) return "(a message the bot can't read: deleted, or out of its reach)";
  const parts: string[] = [];
  if (m.photo) parts.push("[photo]");
  if (m.video) parts.push("[video]");
  if (m.animation) parts.push("[GIF]");
  if (m.video_note) parts.push("[video message]");
  if (m.voice) parts.push("[voice message]");
  if (m.audio) parts.push(m.audio.title ? `[audio: ${m.audio.title}]` : "[audio]");
  if (m.document && !m.animation) parts.push(m.document.file_name ? `[file: ${m.document.file_name}]` : "[file]");
  if (m.sticker) parts.push(`[sticker${m.sticker.emoji ? ` ${m.sticker.emoji}` : ""}]`);
  if (m.poll) parts.push(`[poll: ${m.poll.question ?? ""}${m.poll.options?.length ? ` (${m.poll.options.map((o) => o.text ?? "").join(" / ")})` : ""}]`);
  if (m.venue) parts.push(`[place: ${[m.venue.title, m.venue.address].filter(Boolean).join(", ")}]`);
  else if (m.location) parts.push(`[location: ${m.location.latitude}, ${m.location.longitude}]`);
  if (m.contact) parts.push(`[contact: ${m.contact.first_name ?? ""}]`);
  if (m.forward_origin) parts.push("[forwarded]");
  const body = m.text ?? m.caption ?? "";
  const out = [parts.join(" "), body].filter(Boolean).join("\n");
  const text = out || "(no text)";
  return text.length > MAX_PIN_TEXT ? `${text.slice(0, MAX_PIN_TEXT)}…` : text;
}

/** The pinned message `m`, pinned by the service message `by` (null when only found pinned). */
export function pinOf(m: TgMessage, by: TgMessage | null): Pin {
  return {
    message_id: m.message_id,
    pinned_ms: by ? by.date * 1000 : null,
    pinned_by: by ? nameOf(by.from, by.sender_chat) : null,
    author: m.date === 0 ? null : nameOf(m.from, m.sender_chat),
    sent_ms: m.date ? m.date * 1000 : null,
    text: describe(m),
  };
}

/** A link to a message: public groups by name, private supergroups by number; basic groups have none. */
export function messageLink(chat: { id: string; username: string | null }, messageId: number): string | null {
  if (chat.username) return `https://t.me/${chat.username}/${messageId}`;
  const m = /^-100(\d+)$/.exec(chat.id);
  return m ? `https://t.me/c/${m[1]}/${messageId}` : null;
}

/**
 * What an update asks, or null for anything else. `bot` is the bot's username: a command addressed to another bot
 * (`/link@other`) isn't this one's.
 */
export function interpret(u: TgUpdate, bot: string): Event | null {
  const cm = u.my_chat_member;
  if (cm) {
    if (!GROUPS.has(cm.chat.type)) return null;
    const s = cm.new_chat_member.status;
    const was = cm.old_chat_member?.status ?? "left";
    if (s === "left" || s === "kicked") return { kind: "gone", chat_id: String(cm.chat.id), at_ms: cm.date * 1000 };
    // Added, not promoted or restricted in a group it was already in.
    if ((s === "member" || s === "administrator") && (was === "left" || was === "kicked")) return { kind: "added", chat_id: String(cm.chat.id) };
    return null;
  }
  const m = u.message;
  if (!m) return null;
  const chat = m.chat;
  if (chat.type === "private") {
    return /^\/(start|help|link)(@\w+)?(\s|$)/i.test(m.text ?? "") ? { kind: "start", chat_id: String(chat.id) } : null;
  }
  if (!GROUPS.has(chat.type)) return null;
  // Telegram tells of a migration in both chats: the old group (migrate_to) and the new supergroup (migrate_from).
  if (m.migrate_to_chat_id !== undefined) return { kind: "migrated", from: String(chat.id), to: String(m.migrate_to_chat_id) };
  if (m.migrate_from_chat_id !== undefined) return { kind: "migrated", from: String(m.migrate_from_chat_id), to: String(chat.id) };
  if (m.pinned_message) return { kind: "pin", chat: faceOf(chat), pin: pinOf(m.pinned_message, m) };
  if (m.new_chat_title !== undefined) return { kind: "title", chat: faceOf(chat) };
  const cmd = /^\/link(?:@(\w+))?(?:\s+(\S+))?\s*$/i.exec(m.text ?? "");
  if (cmd) {
    if (cmd[1] && cmd[1].toLowerCase() !== bot.toLowerCase()) return null;
    if (!cmd[2]) return { kind: "link_here", chat_id: String(chat.id), message_id: m.message_id };
    return {
      kind: "link", chat: faceOf(chat), code: cmd[2].toUpperCase(), by: nameOf(m.from, m.sender_chat) ?? "someone", message_id: m.message_id,
      // An admin posting as the group itself is anonymous: only an admin can.
      from_id: m.sender_chat ? null : (m.from?.id ?? null), anonymous_admin: m.sender_chat?.id === chat.id,
    };
  }
  return null;
}

/** The secret Telegram sends with every update (`X-Telegram-Bot-Api-Secret-Token`): derived from the bot's token. */
export async function webhookSecret(token: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("nest-discord telegram webhook"));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Telegram's Bot API, the few methods used. Errors never carry the token (it's in the URL, which isn't quoted). */
export class Telegram {
  constructor(private readonly token: string) {}

  private async call<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const res = await fetch(`${TELEGRAM_API}/bot${this.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; result?: T; description?: string; parameters?: { migrate_to_chat_id?: number } } | null;
    if (!res.ok || !j?.ok) {
      const to = j?.parameters?.migrate_to_chat_id;
      throw new TelegramError(res.status, `Telegram's ${method}: ${String(j?.description ?? res.status).slice(0, 200)}`, typeof to === "number" ? String(to) : undefined);
    }
    return j.result as T;
  }

  getMe = () => this.call<TgUser>("getMe", {});
  getChat = (chatId: string) => this.call<TgChat>("getChat", { chat_id: chatId });
  getChatMember = (chatId: string, userId: number) => this.call<{ status: string }>("getChatMember", { chat_id: chatId, user_id: userId });
  sendMessage = (chatId: string, text: string, replyTo?: number) =>
    this.call<TgMessage>("sendMessage", {
      chat_id: chatId, text, link_preview_options: { is_disabled: true },
      ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
    });
  setWebhook = (url: string, secret: string) => this.call<boolean>("setWebhook", { url, secret_token: secret, allowed_updates: ["message", "my_chat_member"] });
}

export const telegramFrom = (env: { TELEGRAM_BOT_TOKEN?: string }): Telegram | null => (env.TELEGRAM_BOT_TOKEN ? new Telegram(env.TELEGRAM_BOT_TOKEN) : null);

let me: { token: string; username: string } | null = null;

/** The bot's username, asked once per isolate. */
export async function botUsername(env: { TELEGRAM_BOT_TOKEN?: string }): Promise<string> {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new TelegramError(503, "no Telegram bot is set up (the operator's TELEGRAM_BOT_TOKEN)");
  if (me?.token === token) return me.username;
  const u = await new Telegram(token).getMe();
  if (!u.username) throw new TelegramError(502, "Telegram's getMe gave no username");
  me = { token, username: u.username };
  return u.username;
}

/** Telegram's answer to a chat it won't serve the bot: removed from it, or gone. */
export const chatGone = (e: unknown) => e instanceof TelegramError && !e.migrateTo && (e.status === 403 || (e.status === 400 && /chat not found/i.test(e.message)));

/** Whether a member's status is a group admin's. */
export const isAdmin = (status: string) => status === "creator" || status === "administrator";
