// DirectoryDO: which guild each of the app's nest agents belongs to, so an event from nest (which names
// only the agent) reaches its GuildDO. Written when a guild's spawn creates the agent. An agent it doesn't
// know is looked up in nest by its labels once (src/worker.ts), and the answer recorded.

import { DurableObject } from "cloudflare:workers";
import { discordFrom } from "./discord";
import type { Env } from "./env";

export class DirectoryDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // `guild` is null for an agent that isn't one of the app's: its events are acknowledged and dropped.
    this.sql.exec("CREATE TABLE IF NOT EXISTS agents (agent TEXT PRIMARY KEY, guild TEXT, recorded_ms INTEGER NOT NULL)");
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
