// DirectoryDO: which guild each of the app's nest agents belongs to, so an event from nest (which names
// only the agent) reaches its GuildDO. Written when a guild's spawn creates the agent. An agent it doesn't
// know is looked up in nest by its labels once (src/worker.ts), and the answer recorded.

import { DurableObject } from "cloudflare:workers";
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

  /** The agent's guild; null for one known not to be the app's; undefined for one never recorded. */
  lookup(agent: string): string | null | undefined {
    const row = this.sql.exec<{ guild: string | null }>("SELECT guild FROM agents WHERE agent = ?", agent).toArray()[0];
    return row === undefined ? undefined : row.guild;
  }
}
