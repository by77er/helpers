// SessionDO: the dashboard's sign-ins. A session is a random id in an HttpOnly cookie; only its SHA-256 is
// stored, with the Discord user, their OAuth tokens (to re-read which servers they manage) and that list,
// cached for a few minutes. Signing out, or a session past its 7 days, deletes the row.

import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

export const SESSION_MS = 7 * 24 * 3_600_000;

/** A server the user is in, as `GET /users/@me/guilds` lists it. */
export type UserGuild = { id: string; name: string; icon: string | null; owner: boolean; permissions: string };

export type Session = {
  id_hash: string;
  user_id: string;
  username: string;
  global_name: string | null;
  avatar: string | null;
  access_token: string;
  refresh_token: string;
  token_expires_ms: number;
  guilds: string;
  guilds_ms: number;
  expires_ms: number;
};

const UPDATABLE = new Set(["access_token", "refresh_token", "token_expires_ms", "guilds", "guilds_ms"]);

export class SessionDO extends DurableObject<Env> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
      id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, username TEXT NOT NULL, global_name TEXT, avatar TEXT,
      access_token TEXT NOT NULL, refresh_token TEXT NOT NULL, token_expires_ms INTEGER NOT NULL,
      guilds TEXT NOT NULL, guilds_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL)`);
  }

  create(s: Session): void {
    const now = Date.now();
    this.sql.exec("DELETE FROM sessions WHERE expires_ms < ?", now);
    this.sql.exec(
      `INSERT OR REPLACE INTO sessions (id_hash, user_id, username, global_name, avatar, access_token, refresh_token, token_expires_ms, guilds, guilds_ms, expires_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.id_hash, s.user_id, s.username, s.global_name, s.avatar, s.access_token, s.refresh_token, s.token_expires_ms, s.guilds, s.guilds_ms, s.expires_ms,
    );
  }

  get(idHash: string): Session | null {
    const s = this.sql.exec<Session>("SELECT * FROM sessions WHERE id_hash = ?", idHash).toArray()[0];
    if (!s) return null;
    if (s.expires_ms < Date.now()) {
      this.sql.exec("DELETE FROM sessions WHERE id_hash = ?", idHash);
      return null;
    }
    return s;
  }

  update(idHash: string, patch: Partial<Pick<Session, "access_token" | "refresh_token" | "token_expires_ms" | "guilds" | "guilds_ms">>): void {
    for (const [k, v] of Object.entries(patch)) {
      if (!UPDATABLE.has(k)) throw new Error(`not a session column: ${k}`);
      this.sql.exec(`UPDATE sessions SET ${k} = ? WHERE id_hash = ?`, v as string | number, idHash);
    }
  }

  delete(idHash: string): void {
    this.sql.exec("DELETE FROM sessions WHERE id_hash = ?", idHash);
  }
}
