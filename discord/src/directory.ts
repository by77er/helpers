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
/** How long a link the bot's leaving ended can still be carried to the supergroup the group became. */
const GONE_KEPT_MS = 10 * 60 * 1000;
/** How long a migration is remembered, for servers that haven't followed it. */
const MOVES_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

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
    // Basic groups that became supergroups (old id → new), so a server still listing the old id follows it; and links
    // just ended by the bot leaving, so a migration Telegram tells of after that (it may) keeps the link.
    // `carried`: the link came from a tombstone (the bot was told it left first).
    this.sql.exec("CREATE TABLE IF NOT EXISTS tg_moves (from_chat TEXT PRIMARY KEY, to_chat TEXT NOT NULL, ms INTEGER NOT NULL, carried INTEGER NOT NULL DEFAULT 0)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS tg_gone (chat TEXT PRIMARY KEY, guild TEXT NOT NULL, ms INTEGER NOT NULL)");
  }

  /** A new code that links a Telegram group to `guild`, for an hour. A server has at most 5 waiting. */
  telegramCode(guild: string, now = Date.now()): { code: string; expires_ms: number } | { error: string } {
    this.sql.exec("DELETE FROM tg_codes WHERE (chat IS NULL AND expires_ms < ?) OR expires_ms < ?", now, now - USED_CODE_KEPT_MS);
    this.sql.exec("DELETE FROM tg_gone WHERE ms < ?", now - GONE_KEPT_MS);
    this.sql.exec("DELETE FROM tg_moves WHERE ms < ?", now - MOVES_KEPT_MS);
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
   * update) links it again, even once the hour is up, while the group is still linked to the code's server: not once
   * it was unlinked.
   */
  redeemTelegram(code: string, chat: string, mayMove: boolean, now = Date.now()): { guild: string; previous: string | null } | { error: "unknown" | "move" | "full" } {
    const row = this.sql.exec<{ guild: string; expires_ms: number; chat: string | null }>("SELECT guild, expires_ms, chat FROM tg_codes WHERE code = ?", code).toArray()[0];
    if (!row) return { error: "unknown" };
    const previous = this.telegramGuild(chat);
    const fresh = row.expires_ms >= now && (row.chat === null || row.chat === chat);
    const retried = row.chat === chat && previous === row.guild;
    if (!fresh && !retried) return { error: "unknown" };
    if (previous !== null && previous !== row.guild && !mayMove) return { error: "move" };
    const linked = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM tg_chats WHERE guild = ? AND chat != ?", row.guild, chat).one().n;
    if (linked >= MAX_TELEGRAM_GROUPS) return { error: "full" };
    this.sql.exec("UPDATE tg_codes SET chat = ? WHERE code = ?", chat, code);
    this.sql.exec("INSERT INTO tg_chats (chat, guild, linked_ms) VALUES (?, ?, ?) ON CONFLICT (chat) DO UPDATE SET guild = excluded.guild, linked_ms = excluded.linked_ms", chat, row.guild, now);
    return { guild: row.guild, previous };
  }

  /** The bot was added to a group: a link its leaving ended no longer carries to a supergroup. */
  telegramAdded(chat: string): void {
    this.sql.exec("DELETE FROM tg_gone WHERE chat = ?", chat);
  }

  /**
   * Where a pin made in `chat` goes: its server, and the chat it's kept under there (the supergroup a basic group became,
   * for a pin Telegram tells of after the migration). Null when it isn't linked.
   */
  telegramRoute(chat: string): { guild: string; chat: string } | null {
    const g = this.telegramGuild(chat);
    if (g !== null) return { guild: g, chat };
    const to = this.sql.exec<{ to_chat: string }>("SELECT to_chat FROM tg_moves WHERE from_chat = ?", chat).toArray()[0]?.to_chat;
    const tg = to ? this.telegramGuild(to) : null;
    return to && tg ? { guild: tg, chat: to } : null;
  }

  /** The server a Telegram chat is linked to, or null. */
  telegramGuild(chat: string): string | null {
    return this.sql.exec<{ guild: string }>("SELECT guild FROM tg_chats WHERE chat = ?", chat).toArray()[0]?.guild ?? null;
  }

  /**
   * Unlink a chat (the bot left it, or Telegram won't serve it): the server it was linked to, or null. With `guild`, only
   * a link to that server; with `atMs` (when the bot left), only a link made before then.
   */
  telegramGone(chat: string, guild?: string, atMs?: number): string | null {
    const g = this.telegramGuild(chat);
    if (g === null || (guild !== undefined && g !== guild)) return null;
    // Telegram telling late of a removal that came before the group was linked again: the newer link stays. Telegram's
    // times are whole seconds, so only a link from a later second is newer.
    const linkedMs = this.sql.exec<{ linked_ms: number }>("SELECT linked_ms FROM tg_chats WHERE chat = ?", chat).one().linked_ms;
    if (atMs !== undefined && linkedMs >= atMs + 1000) return null;
    this.sql.exec("DELETE FROM tg_chats WHERE chat = ?", chat);
    this.sql.exec("INSERT OR REPLACE INTO tg_gone (chat, guild, ms) VALUES (?, ?, ?)", chat, g, Date.now());
    return g;
  }

  /**
   * A group became a supergroup, with a new id: its link moves with it, also one the bot's leaving the old group just
   * ended (`carried`). The server, or null. Told again, the same.
   */
  telegramMigrated(from: string, to: string, now = Date.now()): { guild: string; carried: boolean } | null {
    const linked = this.telegramGuild(from);
    const gone = linked === null ? (this.sql.exec<{ guild: string }>("SELECT guild FROM tg_gone WHERE chat = ? AND ms >= ?", from, now - GONE_KEPT_MS).toArray()[0]?.guild ?? null) : null;
    const g = linked ?? gone;
    if (g === null) {
      // Told again: as the first time.
      const done = this.sql.exec<{ carried: number }>("SELECT carried FROM tg_moves WHERE from_chat = ? AND to_chat = ?", from, to).toArray()[0];
      const tg = this.telegramGuild(to);
      return tg ? { guild: tg, carried: done?.carried === 1 } : null;
    }
    this.sql.exec("INSERT OR REPLACE INTO tg_moves (from_chat, to_chat, ms, carried) VALUES (?, ?, ?, ?)", from, to, now, gone !== null ? 1 : 0);
    this.sql.exec("DELETE FROM tg_chats WHERE chat = ?", from);
    this.sql.exec("DELETE FROM tg_gone WHERE chat = ?", from);
    // A supergroup linked already (its own code) keeps its link.
    this.sql.exec("INSERT INTO tg_chats (chat, guild, linked_ms) VALUES (?, ?, ?) ON CONFLICT (chat) DO NOTHING", to, g, now);
    const tg = this.telegramGuild(to);
    return tg ? { guild: tg, carried: gone !== null } : null;
  }

  /**
   * What a server should list: the groups linked to it; of the groups it lists (`local`) that aren't, those that became
   * a supergroup now linked to it (old id → new); and those the bot just left (`held`), whose pins it keeps, unshown,
   * for a migration Telegram may tell of next.
   */
  telegramReconcile(guild: string, local: string[], now = Date.now()): { linked: string[]; moved: { from: string; to: string; carried: boolean }[]; held: string[] } {
    const linked = this.sql.exec<{ chat: string }>("SELECT chat FROM tg_chats WHERE guild = ?", guild).toArray().map((r) => r.chat);
    const mine = new Set(linked);
    const moved: { from: string; to: string; carried: boolean }[] = [];
    const held: string[] = [];
    for (const chat of local) {
      if (mine.has(chat)) continue;
      const m = this.sql.exec<{ to_chat: string; carried: number }>("SELECT to_chat, carried FROM tg_moves WHERE from_chat = ?", chat).toArray()[0];
      if (m && mine.has(m.to_chat)) moved.push({ from: chat, to: m.to_chat, carried: m.carried === 1 });
      else if (this.sql.exec("SELECT 1 FROM tg_gone WHERE chat = ? AND guild = ? AND ms >= ?", chat, guild, now - GONE_KEPT_MS).toArray().length) held.push(chat);
    }
    return { linked, moved, held };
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
