// DirectoryDO: which guild each of the app's nest agents belongs to, so an event from nest (which names
// only the agent) reaches its GuildDO. Written when a guild's spawn creates the agent. An agent it doesn't
// know is looked up in nest by its labels once (src/worker.ts), and the answer recorded. Also which Discord server
// each linked Telegram group belongs to, and the link codes waiting to be sent in one (src/telegram.ts).

import { DurableObject } from "cloudflare:workers";
import { discordFrom } from "./discord";
import type { Env } from "./env";
import { LINK_CODE_MS } from "./telegram";

/** Link codes a server may have waiting at once. */
const MAX_WAITING_CODES = 5;
/** Telegram groups a server may have linked. */
export const MAX_TELEGRAM_GROUPS = 20;
/** How long a used code is kept after it expires, so Telegram sending its update again still finds it. */
const USED_CODE_KEPT_MS = 24 * 60 * 60 * 1000;

export class DirectoryDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // `guild` is null for an agent that isn't one of the app's: its events are acknowledged and dropped.
    this.sql.exec("CREATE TABLE IF NOT EXISTS agents (agent TEXT PRIMARY KEY, guild TEXT, recorded_ms INTEGER NOT NULL)");
    // A code is used by the first chat that sends it (`chat`), and by no other; that chat may send it again.
    this.sql.exec("CREATE TABLE IF NOT EXISTS tg_codes (code TEXT PRIMARY KEY, guild TEXT NOT NULL, expires_ms INTEGER NOT NULL, chat TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS tg_chats (chat TEXT PRIMARY KEY, guild TEXT NOT NULL, linked_ms INTEGER NOT NULL)");
  }

  /** A new code that links a Telegram group to `guild`, for an hour. A server has at most 5 waiting. */
  telegramCode(guild: string, now = Date.now()): { code: string; expires_ms: number } | { error: string } {
    this.sql.exec("DELETE FROM tg_codes WHERE (chat IS NULL AND expires_ms < ?) OR expires_ms < ?", now, now - USED_CODE_KEPT_MS);
    const waiting = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tg_codes WHERE guild = ? AND chat IS NULL", guild).one().n;
    if (waiting >= MAX_WAITING_CODES) return { error: `${MAX_WAITING_CODES} link codes are already waiting to be used; one expires within the hour` };
    // 10 characters of 32 (no 0/O, 1/I): 50 bits, guessable only by sending it to the bot in a group.
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const code = [...crypto.getRandomValues(new Uint8Array(10))].map((b) => alphabet[b % 32]).join("");
    const expires_ms = now + LINK_CODE_MS;
    this.sql.exec("INSERT INTO tg_codes (code, guild, expires_ms) VALUES (?, ?, ?)", code, guild, expires_ms);
    return { code, expires_ms };
  }

  /**
   * Link `chat` by `code`: the code's server, and the server the chat was linked to before (null if none). Refused: a code
   * that's unknown, expired unused, or used by another chat (`unknown`); a move from another server, unless `mayMove`
   * (an admin sent it); a server with its fill of groups. The same chat sending its code again (Telegram retrying the
   * update) links it again, even once the hour is up.
   */
  redeemTelegram(code: string, chat: string, mayMove: boolean, now = Date.now()): { guild: string; previous: string | null } | { error: "unknown" | "move" | "full" } {
    const row = this.sql.exec<{ guild: string; expires_ms: number; chat: string | null }>("SELECT guild, expires_ms, chat FROM tg_codes WHERE code = ?", code).toArray()[0];
    if (!row || (row.chat === null ? row.expires_ms < now : row.chat !== chat)) return { error: "unknown" };
    const previous = this.telegramGuild(chat);
    if (previous !== null && previous !== row.guild && !mayMove) return { error: "move" };
    const linked = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tg_chats WHERE guild = ? AND chat != ?", row.guild, chat).one().n;
    if (linked >= MAX_TELEGRAM_GROUPS) return { error: "full" };
    this.sql.exec("UPDATE tg_codes SET chat = ? WHERE code = ?", chat, code);
    this.sql.exec("INSERT INTO tg_chats (chat, guild, linked_ms) VALUES (?, ?, ?) ON CONFLICT (chat) DO UPDATE SET guild = excluded.guild, linked_ms = excluded.linked_ms", chat, row.guild, now);
    return { guild: row.guild, previous };
  }

  /** The server a Telegram chat is linked to, or null. */
  telegramGuild(chat: string): string | null {
    return this.sql.exec<{ guild: string }>("SELECT guild FROM tg_chats WHERE chat = ?", chat).toArray()[0]?.guild ?? null;
  }

  /**
   * Unlink a chat (the bot left it, or Telegram won't serve it): the server it was linked to, or null. With `guild`, only
   * a link to that server.
   */
  telegramGone(chat: string, guild?: string): string | null {
    const g = this.telegramGuild(chat);
    if (g === null || (guild !== undefined && g !== guild)) return null;
    this.sql.exec("DELETE FROM tg_chats WHERE chat = ?", chat);
    return g;
  }

  /** A group became a supergroup, with a new id: its link moves with it. The server, or null (also when told again). */
  telegramMigrated(from: string, to: string): string | null {
    const g = this.telegramGuild(from);
    if (g === null) return this.telegramGuild(to);
    this.sql.exec("DELETE FROM tg_chats WHERE chat = ?", from);
    this.sql.exec("INSERT INTO tg_chats (chat, guild, linked_ms) VALUES (?, ?, ?) ON CONFLICT (chat) DO UPDATE SET guild = excluded.guild", to, g, Date.now());
    return g;
  }

  record(agent: string, guild: string | null): void {
    this.sql.exec("INSERT INTO agents (agent, guild, recorded_ms) VALUES (?, ?, ?) ON CONFLICT (agent) DO UPDATE SET guild = excluded.guild", agent, guild, Date.now());
  }

  private botGuildCache: { at: number; ids: string[] } | null = null;

  /** The servers the bot is in, from Discord, trusted for a minute. */
  async botGuilds(): Promise<string[]> {
    if (this.botGuildCache && Date.now() - this.botGuildCache.at < 60_000) return this.botGuildCache.ids;
    const d = discordFrom(this.env);
    if (!d) return [];
    const ids = (await d.botGuilds()).map((g) => g.id);
    this.botGuildCache = { at: Date.now(), ids };
    return ids;
  }

  /** Forget the bot's servers, so the next read asks Discord (it was just added to or removed from one). */
  forgetBotGuilds(): void {
    this.botGuildCache = null;
  }

  /** The agent's guild; null for one known not to be the app's; undefined for one never recorded. */
  lookup(agent: string): string | null | undefined {
    const row = this.sql.exec<{ guild: string | null }>("SELECT guild FROM agents WHERE agent = ?", agent).toArray()[0];
    return row === undefined ? undefined : row.guild;
  }
}
