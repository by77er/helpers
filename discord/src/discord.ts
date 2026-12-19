// Discord's REST API (v10), the few routes the app uses, and the shapes it reads. A 429 or 5xx throws a
// DiscordError the caller retries from its outbox at `retryAfterMs`; the token is never logged.
// https://discord.com/developers/docs/reference

export const API = "https://discord.com/api/v10";

/** An approval post's Approve and Deny buttons, for `<prefix>:y|n:<id>`. */
export const approvalButtons = (prefix: string, id: string) => [
  { type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: `${prefix}:y:${id}` }, { type: 2, style: 4, label: "Deny", custom_id: `${prefix}:n:${id}` }] },
];

/**
 * A message's buttons as people see and click them (kind, colour, label, emoji, link, disabled, and what a click
 * sends), to compare with what the bot posted: someone who can edit a webhook's post could rewire Deny to approve.
 */
export function buttonFace(rows: unknown): string {
  const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
  return JSON.stringify(
    list(rows).map((r) => [r.type, list(r.components).map((c) => [c.type, c.style, c.label ?? null, c.emoji ?? null, c.url ?? null, !!c.disabled, c.custom_id ?? null])]),
  );
}

export class DiscordError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | null,
    message: string,
    /** When Discord said to try again (a 429's `retry_after`), else null. */
    readonly retryAfterMs: number | null,
  ) {
    super(`discord ${status}${code !== null ? ` (${code})` : ""}: ${message}`);
  }
  /** A refusal that will repeat (a 4xx that isn't a rate limit). */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 429 && this.status !== 408;
  }
}

/** Discord's JSON error codes the app acts on. */
export const ERR = {
  UNKNOWN_CHANNEL: 10003,
  UNKNOWN_MESSAGE: 10008,
  UNKNOWN_ROLE: 10011,
  UNKNOWN_WEBHOOK: 10015,
  MAX_WEBHOOKS: 30007,
  MISSING_ACCESS: 50001,
  MISSING_PERMISSIONS: 50013,
} as const;

export interface User {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface Attachment {
  id: string;
  filename: string;
  url: string;
  content_type?: string;
  size?: number;
  /** A picture's or video's dimensions. */
  width?: number | null;
  height?: number | null;
  /** A voice message's length. */
  duration_secs?: number;
}

export interface Message {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: User;
  member?: { nick?: string | null };
  content: string;
  timestamp?: string;
  webhook_id?: string;
  mention_roles?: string[];
  attachments?: Attachment[];
  /** Bit flags: 1 << 13 is a voice message. */
  flags?: number;
  message_reference?: { message_id?: string; channel_id?: string };
  referenced_message?: Message | null;
}

export interface Channel {
  id: string;
  type: number;
  guild_id?: string;
  name?: string;
  parent_id?: string | null;
  topic?: string | null;
  position?: number;
  /** A thread's state. */
  thread_metadata?: { archived?: boolean; locked?: boolean; auto_archive_duration?: number };
  permission_overwrites?: { id: string; type: number; allow: string; deny: string }[];
}

export const PERM = {
  ADMINISTRATOR: 1n << 3n,
  MANAGE_CHANNELS: 1n << 4n,
  MANAGE_GUILD: 1n << 5n,
  VIEW_CHANNEL: 1n << 10n,
  MANAGE_THREADS: 1n << 34n,
  CREATE_PUBLIC_THREADS: 1n << 35n,
  /** Pinning and unpinning (split from Manage Messages, which no longer grants it). */
  PIN_MESSAGES: 1n << 51n,
} as const;

/**
 * Discord's permissions by the names agents use (snake_case of the docs' names), for channel overwrites and roles.
 * https://discord.com/developers/docs/topics/permissions#permissions-bitwise-permission-flags
 */
export const PERMISSION_BITS: Record<string, number> = {
  create_instant_invite: 0, kick_members: 1, ban_members: 2, administrator: 3, manage_channels: 4, manage_guild: 5, add_reactions: 6,
  view_audit_log: 7, priority_speaker: 8, stream: 9, view_channel: 10, send_messages: 11, send_tts_messages: 12, manage_messages: 13,
  embed_links: 14, attach_files: 15, read_message_history: 16, mention_everyone: 17, use_external_emojis: 18, view_guild_insights: 19,
  connect: 20, speak: 21, mute_members: 22, deafen_members: 23, move_members: 24, use_vad: 25, change_nickname: 26, manage_nicknames: 27,
  manage_roles: 28, manage_webhooks: 29, manage_guild_expressions: 30, use_application_commands: 31, request_to_speak: 32,
  manage_events: 33, manage_threads: 34, create_public_threads: 35, create_private_threads: 36, use_external_stickers: 37,
  send_messages_in_threads: 38, use_embedded_activities: 39, moderate_members: 40, view_creator_monetization_analytics: 41, use_soundboard: 42, create_guild_expressions: 43,
  create_events: 44, use_external_sounds: 45, send_voice_messages: 46, set_voice_channel_status: 48, send_polls: 49, use_external_apps: 50, pin_messages: 51,
  bypass_slowmode: 52,
};

/** Permission names as Discord's bit field (a decimal string), or the first name it doesn't know. */
export function permissionBits(names: unknown): { bits: string } | { unknown: string } {
  let bits = 0n;
  for (const n of Array.isArray(names) ? names : []) {
    const k = typeof n === "string" ? n.trim().toLowerCase() : "";
    if (!Object.hasOwn(PERMISSION_BITS, k)) return { unknown: String(n) };
    bits |= 1n << BigInt(PERMISSION_BITS[k]!);
  }
  return { bits: bits.toString() };
}

/** A bit field's permissions by name (those this app names; others are left out). */
export function permissionNames(bits: string | undefined): string[] {
  const b = BigInt(bits || "0");
  return Object.entries(PERMISSION_BITS).filter(([, i]) => b & (1n << BigInt(i))).map(([k]) => k);
}

export interface Role {
  id: string;
  name: string;
  permissions: string;
  color?: number;
  hoist?: boolean;
  mentionable?: boolean;
  managed?: boolean;
  position?: number;
}

export interface Member {
  user?: User;
  nick?: string | null;
  roles: string[];
  joined_at?: string;
  communication_disabled_until?: string | null;
}

export interface ScheduledEvent {
  id: string;
  name: string;
  description?: string | null;
  scheduled_start_time: string;
  scheduled_end_time?: string | null;
  entity_type: number;
  channel_id?: string | null;
  entity_metadata?: { location?: string } | null;
  status: number;
}

/**
 * Whether @everyone may view a channel: the @everyone role's permissions with the channel's overwrite for
 * it applied (its id is the guild's).
 * https://discord.com/developers/docs/topics/permissions#permission-overwrites
 */
export function everyoneCanView(guildId: string, everyonePerms: bigint, channel: Channel): boolean {
  let perms = everyonePerms;
  if (perms & PERM.ADMINISTRATOR) return true;
  const ow = channel.permission_overwrites?.find((o) => o.id === guildId);
  if (ow) perms = (perms & ~BigInt(ow.deny)) | BigInt(ow.allow);
  return (perms & PERM.VIEW_CHANNEL) !== 0n;
}

export interface Webhook {
  id: string;
  token?: string;
  application_id?: string | null;
  channel_id?: string;
}

/** Thread channel types (announcement, public, private): a webhook posts to them through its parent. */
export const THREAD_TYPES = new Set([10, 11, 12]);
/** Channel types an agent may post to and read: text, announcement, the threads, voice text, forum posts. */
export const TEXT_TYPES = new Set([0, 2, 5, 10, 11, 12, 15]);
/** Channel types by name. */
export const CHANNEL = { TEXT: 0, VOICE: 2, CATEGORY: 4, ANNOUNCEMENT: 5, ANNOUNCEMENT_THREAD: 10, PUBLIC_THREAD: 11, PRIVATE_THREAD: 12, STAGE: 13, FORUM: 15 } as const;

/** A file to attach to a message. */
export interface OutgoingFile {
  name: string;
  type: string;
  bytes: Uint8Array;
}

/**
 * The most file bytes the app attaches to one message: Discord's upload limit on a server without boosts
 * (boosted servers allow more; the app doesn't ask which).
 */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Files on one message, at most (Discord takes 10; agents attach up to 4). */
export const MAX_FILES_OUT = 4;

/** Message content is at most 2000 characters. */
export const MAX_CONTENT = 2000;

export interface DiscordConfig {
  token: string;
  /** For Discord's required `User-Agent: DiscordBot (<url>, <version>)`. */
  userAgentUrl?: string;
}

export class Discord {
  constructor(private readonly config: DiscordConfig) {}

  async call<T>(method: string, path: string, body?: unknown, o: { query?: Record<string, string>; reason?: string; auth?: boolean } = {}): Promise<T> {
    const url = new URL(API + path);
    for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, v);
    // A FormData body goes as multipart/form-data (fetch writes its content-type, with the boundary).
    const form = body instanceof FormData;
    const res = await fetch(url.toString(), {
      method,
      headers: {
        ...(o.auth === false ? {} : { authorization: `Bot ${this.config.token}` }),
        "user-agent": `DiscordBot (${this.config.userAgentUrl ?? "https://github.com/nest-discord"}, 1)`,
        ...(body === undefined || form ? {} : { "content-type": "application/json" }),
        ...(o.reason ? { "x-audit-log-reason": encodeURIComponent(o.reason) } : {}),
      },
      ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
      signal: AbortSignal.timeout(form ? 120_000 : 15_000),
    });
    const text = await res.text();
    if (res.ok) return (text ? JSON.parse(text) : {}) as T;
    let code: number | null = null;
    let message = text.slice(0, 200);
    let retryAfterMs: number | null = null;
    try {
      const e = JSON.parse(text) as { code?: unknown; message?: unknown; retry_after?: unknown };
      if (typeof e.code === "number") code = e.code;
      if (typeof e.message === "string") message = e.message;
      if (typeof e.retry_after === "number") retryAfterMs = Math.ceil(e.retry_after * 1000);
    } catch {
      // not JSON: Cloudflare's own page
    }
    if (res.status === 429 && retryAfterMs === null) {
      const h = Number(res.headers.get("retry-after"));
      retryAfterMs = Number.isFinite(h) && h > 0 ? h * 1000 : 1000;
    }
    throw new DiscordError(res.status, code, message, retryAfterMs);
  }

  getChannel(id: string): Promise<Channel> {
    return this.call("GET", `/channels/${id}`);
  }

  guildChannels(guild: string): Promise<Channel[]> {
    return this.call("GET", `/guilds/${guild}/channels`);
  }

  getGuild(guild: string): Promise<{ id: string; name: string; owner_id?: string }> {
    return this.call("GET", `/guilds/${guild}`);
  }

  /** The servers the bot is in (up to 200: past that, page with `after`). */
  botGuilds(): Promise<{ id: string; name: string; icon: string | null }[]> {
    return this.call("GET", "/users/@me/guilds", undefined, { query: { limit: "200" } });
  }

  guildRoles(guild: string): Promise<Role[]> {
    return this.call("GET", `/guilds/${guild}/roles`);
  }

  /** A role with what it says (Manage Roles; permissions only within the bot's own). */
  newRole(guild: string, body: { name: string; permissions: string; color?: number; hoist?: boolean; mentionable?: boolean }, reason: string): Promise<Role> {
    return this.call("POST", `/guilds/${guild}/roles`, body, { reason });
  }

  editRole(guild: string, role: string, body: Record<string, unknown>, reason: string): Promise<Role> {
    return this.call("PATCH", `/guilds/${guild}/roles/${role}`, body, { reason });
  }

  getMember(guild: string, user: string): Promise<Member> {
    return this.call("GET", `/guilds/${guild}/members/${user}`);
  }

  async memberRole(guild: string, user: string, role: string, add: boolean, reason: string): Promise<void> {
    await this.call(add ? "PUT" : "DELETE", `/guilds/${guild}/members/${user}/roles/${role}`, undefined, { reason });
  }

  /** Change a member: `communication_disabled_until` times them out (Moderate Members), `nick` renames them. */
  editMember(guild: string, user: string, body: Record<string, unknown>, reason: string): Promise<Member> {
    return this.call("PATCH", `/guilds/${guild}/members/${user}`, body, { reason });
  }

  async kick(guild: string, user: string, reason: string): Promise<void> {
    await this.call("DELETE", `/guilds/${guild}/members/${user}`, undefined, { reason });
  }

  async ban(guild: string, user: string, deleteMessageSeconds: number, reason: string): Promise<void> {
    await this.call("PUT", `/guilds/${guild}/bans/${user}`, { delete_message_seconds: deleteMessageSeconds }, { reason });
  }

  async unban(guild: string, user: string, reason: string): Promise<void> {
    await this.call("DELETE", `/guilds/${guild}/bans/${user}`, undefined, { reason });
  }

  /** Set (or with both empty, remove) a role's or member's overwrite on a channel. */
  async setOverwrite(channel: string, target: string, type: 0 | 1, allow: string, deny: string, reason: string): Promise<void> {
    if (allow === "0" && deny === "0") await this.call("DELETE", `/channels/${channel}/permissions/${target}`, undefined, { reason });
    else await this.call("PUT", `/channels/${channel}/permissions/${target}`, { type, allow, deny }, { reason });
  }

  async deleteMessage(channel: string, message: string, reason: string): Promise<void> {
    await this.call("DELETE", `/channels/${channel}/messages/${message}`, undefined, { reason });
  }

  createInvite(channel: string, body: { max_age: number; max_uses: number; unique: boolean }, reason: string): Promise<{ code: string; expires_at?: string | null }> {
    return this.call("POST", `/channels/${channel}/invites`, body, { reason });
  }

  scheduledEvents(guild: string): Promise<ScheduledEvent[]> {
    return this.call("GET", `/guilds/${guild}/scheduled-events`);
  }

  createEvent(guild: string, body: Record<string, unknown>, reason: string): Promise<ScheduledEvent> {
    return this.call("POST", `/guilds/${guild}/scheduled-events`, body, { reason });
  }

  editEvent(guild: string, event: string, body: Record<string, unknown>, reason: string): Promise<ScheduledEvent> {
    return this.call("PATCH", `/guilds/${guild}/scheduled-events/${event}`, body, { reason });
  }

  async deleteEvent(guild: string, event: string, reason: string): Promise<void> {
    await this.call("DELETE", `/guilds/${guild}/scheduled-events/${event}`, undefined, { reason });
  }

  messages(channel: string, q: { limit: number; before?: string }): Promise<Message[]> {
    return this.call("GET", `/channels/${channel}/messages`, undefined, { query: { limit: String(q.limit), ...(q.before ? { before: q.before } : {}) } });
  }

  getMessage(channel: string, id: string): Promise<Message> {
    return this.call("GET", `/channels/${channel}/messages/${id}`);
  }

  createRole(guild: string, name: string, reason: string): Promise<{ id: string }> {
    return this.call("POST", `/guilds/${guild}/roles`, { name, mentionable: true, permissions: "0", hoist: false }, { reason });
  }

  async deleteRole(guild: string, role: string, reason: string): Promise<void> {
    await this.call("DELETE", `/guilds/${guild}/roles/${role}`, undefined, { reason });
  }

  channelWebhooks(channel: string): Promise<Webhook[]> {
    return this.call("GET", `/channels/${channel}/webhooks`);
  }

  createWebhook(channel: string, name: string): Promise<Webhook> {
    return this.call("POST", `/channels/${channel}/webhooks`, { name }, { reason: "nest agents post through this webhook" });
  }

  /** A new channel in the server (Manage Channels). */
  createChannel(guild: string, body: { name: string; type: number; topic?: string; parent_id?: string }, reason: string): Promise<Channel> {
    return this.call("POST", `/guilds/${guild}/channels`, body, { reason });
  }

  /** Change a channel or thread (Manage Channels; a thread: Manage Threads). */
  editChannel(id: string, body: Record<string, unknown>, reason: string): Promise<Channel> {
    return this.call("PATCH", `/channels/${id}`, body, { reason });
  }

  async deleteChannel(id: string, reason: string): Promise<void> {
    await this.call("DELETE", `/channels/${id}`, undefined, { reason });
  }

  /** A thread from a message, or on its own (a public thread: Create Public Threads). */
  startThread(channel: string, body: { name: string; type?: number; auto_archive_duration?: number }, reason: string, message?: string): Promise<Channel> {
    return this.call("POST", message ? `/channels/${channel}/messages/${message}/threads` : `/channels/${channel}/threads`, body, { reason });
  }

  /** The server's active threads (every kind the bot can see). */
  activeThreads(guild: string): Promise<{ threads: Channel[] }> {
    return this.call("GET", `/guilds/${guild}/threads/active`);
  }

  /** Post as `username` through a webhook; `wait` so the message (its id) comes back. In a forum, `thread_name` starts a post. */
  executeWebhook(
    webhook: { id: string; token: string },
    body: { content: string; username: string; avatar_url?: string; allowed_mentions: unknown; components?: unknown[]; thread_name?: string },
    threadId?: string,
  ): Promise<Message> {
    return this.call("POST", `/webhooks/${webhook.id}/${webhook.token}`, body, { query: { wait: "true", ...(threadId ? { thread_id: threadId } : {}) }, auth: false });
  }

  /**
   * Post as `username` through a webhook with files attached: multipart/form-data, the message as
   * `payload_json` and each file as `files[n]`, named in its `attachments` by `n`.
   * https://discord.com/developers/docs/reference#uploading-files
   */
  executeWebhookWithFiles(
    webhook: { id: string; token: string },
    body: { content: string; username: string; avatar_url?: string; allowed_mentions: unknown; components?: unknown[] },
    files: OutgoingFile[],
    threadId?: string,
  ): Promise<Message> {
    const form = new FormData();
    form.set("payload_json", JSON.stringify({ ...body, attachments: files.map((f, i) => ({ id: i, filename: f.name })) }));
    files.forEach((f, i) => form.set(`files[${i}]`, new Blob([f.bytes as Uint8Array<ArrayBuffer>], { type: f.type }), f.name));
    return this.call("POST", `/webhooks/${webhook.id}/${webhook.token}`, form, { query: { wait: "true", ...(threadId ? { thread_id: threadId } : {}) }, auth: false });
  }

  /** Edit a message a webhook posted, with that webhook's token (no bot permission needed). */
  editWebhookMessage(webhook: { id: string; token: string }, message: string, body: { content: string; allowed_mentions: unknown }, threadId?: string): Promise<Message> {
    return this.call("PATCH", `/webhooks/${webhook.id}/${webhook.token}/messages/${message}`, body, { ...(threadId ? { query: { thread_id: threadId } } : {}), auth: false });
  }

  /** Pin or unpin a message (needs Pin Messages in the channel). */
  async pin(channel: string, message: string, pinned: boolean, reason: string): Promise<void> {
    await this.call(pinned ? "PUT" : "DELETE", `/channels/${channel}/messages/pins/${message}`, undefined, { reason });
  }

  async react(channel: string, message: string, emoji: string): Promise<void> {
    await this.call("PUT", `/channels/${channel}/messages/${message}/reactions/${encodeURIComponent(emoji)}/@me`);
  }

  /**
   * Point the application's interactions at `url` (Edit Current Application). Discord checks the URL at once
   * by sending it a signed PING, which the Worker must answer.
   * https://discord.com/developers/docs/resources/application#edit-current-application
   */
  async setInteractionsEndpoint(url: string): Promise<void> {
    await this.call("PATCH", "/applications/@me", { interactions_endpoint_url: url });
  }

  /** Replace the slash commands, globally. */
  putCommands(app: string, commands: unknown[]): Promise<unknown> {
    return this.call("PUT", `/applications/${app}/commands`, commands);
  }

  /** Edit an interaction's original response (its token lasts 15 minutes). */
  editOriginal(app: string, token: string, body: { content: string; allowed_mentions?: unknown; components?: unknown[] }): Promise<unknown> {
    return this.call("PATCH", `/webhooks/${app}/${token}/messages/@original`, body, { auth: false });
  }
}

export function discordFrom(env: { DISCORD_BOT_TOKEN?: string }): Discord | null {
  return env.DISCORD_BOT_TOKEN ? new Discord({ token: env.DISCORD_BOT_TOKEN }) : null;
}

const fromHex = (s: string): Uint8Array<ArrayBuffer> | null => {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(s)) return null;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/**
 * Whether an interaction request is Discord's: Ed25519 over `timestamp + body` with the application's
 * public key. Discord sends test requests with bad signatures and requires a 401 for them.
 * https://discord.com/developers/docs/interactions/overview#setting-up-an-endpoint-validating-security-request-headers
 */
export async function verifyInteraction(publicKeyHex: string, signatureHex: string | null, timestamp: string | null, body: string): Promise<boolean> {
  if (!signatureHex || !timestamp) return false;
  const key = fromHex(publicKeyHex);
  const sig = fromHex(signatureHex);
  if (!key || key.length !== 32 || !sig || sig.length !== 64) return false;
  try {
    const k = await crypto.subtle.importKey("raw", key, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, k, sig, new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}
