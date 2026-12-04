// GatewayDO: the app's one Discord Gateway connection, for every guild the bot is in. It does the IO for
// GatewayCore (src/gateway-core.ts): the socket, the heartbeat timer, and the session it persists so a
// restart (a deploy, an eviction) resumes and misses nothing. Each dispatch an agent could care about goes
// to its guild's GuildDO through a durable queue, in order per guild, retried until the guild takes it. A
// watchdog alarm reconnects whenever the socket is gone.

import { DurableObject } from "cloudflare:workers";
import type { Message } from "./discord";
import { directory, type Env, guild } from "./env";
import { type Action, GatewayCore, NO_SESSION, type Payload, RESUME_CLOSE, type Session } from "./gateway-core";

/** The watchdog's period: it reconnects a lost socket within this. */
export const WATCHDOG_MS = 30_000;
/** How often the sequence number is persisted while events flow (on top of every new session). */
const SEQ_PERSIST_MS = 10_000;

export interface GatewayStatus {
  enabled: boolean;
  connected: boolean;
  fatal: string | null;
  session: boolean;
  seq: number | null;
  failures: number;
  lastEventMs: number | null;
  botUserId: string | null;
  pendingDeliveries: number;
}

/** What a guild is handed from the gateway. */
type Delivery =
  | { kind: "note_guild"; name: string }
  | { kind: "removed" }
  | { kind: "message"; message: Message }
  | { kind: "forget_channel"; channel: string; gone: boolean }
  | { kind: "role_deleted"; role: string }
  | { kind: "forget_permissions" };

/** Attempts at one delivery before it's given up (about two hours of backoff). */
const DELIVERY_ATTEMPTS = 30;

/** The fields of a message the app reads, so each RPC to a guild carries no more. */
export function trimMessage(m: Message, depth = 0): Message {
  return {
    id: m.id,
    channel_id: m.channel_id,
    ...(m.guild_id ? { guild_id: m.guild_id } : {}),
    author: { id: m.author.id, username: m.author.username, global_name: m.author.global_name ?? null, ...(m.author.bot ? { bot: true } : {}) },
    ...(m.member?.nick ? { member: { nick: m.member.nick } } : {}),
    content: m.content ?? "",
    ...(m.webhook_id ? { webhook_id: m.webhook_id } : {}),
    mention_roles: m.mention_roles ?? [],
    ...(m.flags ? { flags: m.flags } : {}),
    attachments: (m.attachments ?? []).map((a) => ({
      id: a.id, filename: a.filename, url: a.url, ...(a.content_type ? { content_type: a.content_type } : {}), ...(a.size ? { size: a.size } : {}),
      ...(a.width && a.height ? { width: a.width, height: a.height } : {}), ...(a.duration_secs ? { duration_secs: a.duration_secs } : {}),
    })),
    ...(m.message_reference ? { message_reference: m.message_reference } : {}),
    ...(depth === 0 && m.referenced_message ? { referenced_message: trimMessage(m.referenced_message, 1) } : {}),
  };
}

/**
 * Whether a message could be for an agent: it pings a role, it replies to a webhook's message, or it was
 * posted in an agent's home channel by a person. The guild decides whether the role, the webhook or the home
 * is an agent's; everything else never leaves this object.
 */
export function mayConcernAgents(m: Message, botUserId: string | null, homes: ReadonlySet<string> = new Set()): boolean {
  if (!m.guild_id || m.author?.id === botUserId) return false;
  if ((m.mention_roles?.length ?? 0) > 0 || !!m.referenced_message?.webhook_id) return true;
  return homes.has(m.channel_id) && !m.author?.bot && !m.webhook_id;
}

export class GatewayDO extends DurableObject<Env> {
  private core: GatewayCore | null = null;
  private ws: WebSocket | null = null;
  private connecting = false;
  private heartbeat: ReturnType<typeof setTimeout> | null = null;
  private pending: ReturnType<typeof setTimeout> | null = null;
  private enabled = false;
  private fatal: string | null = null;
  private botUserId: string | null = null;
  private lastSeqWrite = 0;
  private lastEventMs: number | null = null;
  /** Bumped by every connect and by a stop: a connect that finds it changed was overtaken, and closes. */
  private generation = 0;
  private draining = false;
  /** The home channels' ids, kept in step with the table (read on every message). */
  private readonly homes = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Dispatches for guilds, written the moment the frame arrives (before its seq is ever persisted) and
    // deleted once the guild has taken them: a deploy or a guild's failure delays them, never loses them.
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, due_ms INTEGER NOT NULL)`);
    // Agents' home channels, by guild (each guild replaces its own set): every person's message there is
    // forwarded, not only those that ping an agent.
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS home_channels (channel TEXT PRIMARY KEY, guild TEXT NOT NULL)");
    for (const r of ctx.storage.sql.exec<{ channel: string }>("SELECT channel FROM home_channels").toArray()) this.homes.add(r.channel);
    ctx.blockConcurrencyWhile(async () => {
      this.enabled = (await ctx.storage.get<boolean>("enabled")) ?? false;
      this.fatal = (await ctx.storage.get<string>("fatal")) ?? null;
      this.botUserId = (await ctx.storage.get<string>("bot_user")) ?? null;
    });
  }

  private async coreOf(): Promise<GatewayCore | null> {
    if (this.core) return this.core;
    if (!this.env.DISCORD_BOT_TOKEN) return null;
    const session = (await this.ctx.storage.get<Session>("session")) ?? NO_SESSION;
    this.core = new GatewayCore({ token: this.env.DISCORD_BOT_TOKEN }, session);
    return this.core;
  }

  /** Turn the connection on (and clear a fatal stop): from /admin/setup or /admin/gateway/start. */
  async start(): Promise<GatewayStatus> {
    this.enabled = true;
    this.fatal = null;
    await this.ctx.storage.put("enabled", true);
    await this.ctx.storage.delete("fatal");
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    await this.ensure();
    return this.status();
  }

  async stop(): Promise<GatewayStatus> {
    this.enabled = false;
    this.generation++;
    await this.ctx.storage.put("enabled", false);
    await this.ctx.storage.deleteAlarm();
    this.drop(1000);
    return this.status();
  }

  status(): GatewayStatus {
    return {
      enabled: this.enabled,
      connected: this.ws !== null,
      fatal: this.fatal,
      session: !!this.core?.session.sessionId,
      seq: this.core?.session.seq ?? null,
      failures: this.core?.failures ?? 0,
      lastEventMs: this.lastEventMs,
      botUserId: this.botUserId,
      pendingDeliveries: this.ctx.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries").one().n,
    };
  }

  /** The cron's check: the watchdog alarm is armed, the socket up, and deliveries moving. */
  async watchdog(): Promise<void> {
    if (!this.enabled) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
    await this.ensure();
    void this.drain();
  }

  /** Connect if the connection should be up and isn't (the watchdog, the cron, a start). */
  async ensure(): Promise<void> {
    if (!this.enabled || this.fatal || this.ws || this.connecting || this.pending) return;
    const core = await this.coreOf();
    if (!core) return;
    await this.openSocket(core.connectUrl());
  }

  override async alarm(): Promise<void> {
    void this.drain();
    if (!this.enabled) return;
    await this.ensure();
    if (this.core) await this.persist();
    await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_MS);
  }

  private async persist(): Promise<void> {
    if (!this.core) return;
    this.lastSeqWrite = Date.now();
    await this.ctx.storage.put("session", this.core.session);
  }

  private async openSocket(url: string): Promise<void> {
    const core = await this.coreOf();
    if (!core) return;
    this.connecting = true;
    const gen = ++this.generation;
    let ws: WebSocket | null = null;
    try {
      // Workers open an outbound WebSocket with a fetch upgrade, on the https scheme.
      const res = await fetch(url.replace(/^wss:/, "https:"), { headers: { upgrade: "websocket" }, signal: AbortSignal.timeout(15_000) });
      ws = res.webSocket;
      if (!ws) throw new Error(`gateway answered ${res.status} without a socket`);
      ws.accept();
    } catch (e) {
      console.error("gateway connect failed", String(e));
      this.connecting = false;
      if (gen === this.generation && this.enabled) this.apply(core.step({ kind: "closed", code: 1006 }));
      return;
    }
    this.connecting = false;
    if (gen !== this.generation || !this.enabled) {
      // A stop (or a newer connect) came while this one was opening: it never speaks.
      try {
        ws.close(1000, "stopped");
      } catch {
        // already closed
      }
      void this.ensure();
      return;
    }
    this.ws = ws;
    core.opened();
    const socket = ws;
    socket.addEventListener("message", (e) => this.onFrame(socket, e.data));
    socket.addEventListener("close", (e) => this.onClose(socket, e.code));
    socket.addEventListener("error", () => this.onClose(socket, 1006));
  }

  private onFrame(socket: WebSocket, data: unknown): void {
    if (socket !== this.ws || !this.core) return;
    let payload: Payload;
    try {
      payload = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer)) as Payload;
    } catch {
      return;
    }
    this.apply(this.core.step({ kind: "frame", payload }));
    if (payload.op === 0 && Date.now() - this.lastSeqWrite > SEQ_PERSIST_MS) void this.persist();
  }

  private onClose(socket: WebSocket, code: number): void {
    if (socket !== this.ws || !this.core) return;
    this.ws = null;
    this.clearHeartbeat();
    console.log("gateway closed", code);
    this.apply(this.core.step({ kind: "closed", code }));
  }

  private clearHeartbeat(): void {
    if (this.heartbeat) clearTimeout(this.heartbeat);
    this.heartbeat = null;
  }

  /** Close the socket we hold, if any, without feeding its close back to the core. */
  private drop(code: number): void {
    const ws = this.ws;
    this.ws = null;
    this.clearHeartbeat();
    if (this.pending) clearTimeout(this.pending);
    this.pending = null;
    if (ws) {
      try {
        ws.close(code, "reconnecting");
      } catch {
        // already closed
      }
    }
  }

  private apply(actions: Action[]): void {
    for (const a of actions) {
      switch (a.kind) {
        case "send":
          try {
            this.ws?.send(JSON.stringify(a.payload));
          } catch (e) {
            console.error("gateway send failed", String(e));
          }
          break;
        case "heartbeat_in":
          this.clearHeartbeat();
          this.heartbeat = setTimeout(() => {
            this.heartbeat = null;
            if (this.core && this.ws) this.apply(this.core.step({ kind: "heartbeat_due" }));
          }, a.ms);
          break;
        case "dispatch":
          this.lastEventMs = Date.now();
          this.route(a.t, a.d);
          break;
        case "reconnect":
          this.drop(RESUME_CLOSE);
          if (!this.enabled) break;
          this.pending = setTimeout(() => {
            this.pending = null;
            void this.openSocket(a.url);
          }, a.delayMs);
          break;
        case "fatal":
          console.error("gateway stopped:", a.reason);
          this.fatal = a.reason;
          void this.ctx.storage.put("fatal", a.reason);
          this.drop(1000);
          break;
        case "persist":
          void this.persist();
          break;
      }
    }
  }

  /** Guild `guildId`'s agents' home channels, now: replaces what it sent before. */
  async setHomeChannels(guildId: string, channels: string[]): Promise<void> {
    const sql = this.ctx.storage.sql;
    for (const r of sql.exec<{ channel: string }>("SELECT channel FROM home_channels WHERE guild = ?", guildId).toArray()) this.homes.delete(r.channel);
    sql.exec("DELETE FROM home_channels WHERE guild = ?", guildId);
    for (const c of channels.slice(0, 100)) {
      sql.exec("INSERT INTO home_channels (channel, guild) VALUES (?, ?) ON CONFLICT (channel) DO UPDATE SET guild = excluded.guild", c, guildId);
      this.homes.add(c);
    }
  }

  /** Queue a dispatch for a guild, durably, and start handing them over. */
  private toGuild(guildId: string, d: Delivery): void {
    this.ctx.storage.sql.exec("INSERT INTO deliveries (guild, kind, payload, due_ms) VALUES (?, ?, ?, ?)", guildId, d.kind, JSON.stringify(d), Date.now());
    void this.drain();
  }

  private async handOver(guildId: string, d: Delivery): Promise<void> {
    const g = guild(this.env, guildId);
    switch (d.kind) {
      case "note_guild":
        return g.noteGuild(guildId, d.name);
      case "removed":
        return g.removedFromGuild(guildId);
      case "message":
        await g.onMessage(guildId, d.message);
        return;
      case "forget_channel":
        return g.forgetChannel(guildId, d.channel, d.gone);
      case "role_deleted":
        return g.roleDeleted(guildId, d.role);
      case "forget_permissions":
        return g.forgetPermissions(guildId);
    }
  }

  /**
   * Hand queued deliveries to their guilds: each guild's in the gateway's order (a guild whose head failed
   * waits, with backoff), guilds in parallel. Every guild method is idempotent, so a delivery that landed
   * but whose answer was lost is safely sent again.
   */
  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (;;) {
        const rows = this.ctx.storage.sql
          .exec<{ id: number; guild: string; payload: string; attempts: number }>("SELECT id, guild, payload, attempts FROM deliveries WHERE due_ms <= ? ORDER BY id LIMIT 200", Date.now())
          .toArray();
        if (rows.length === 0) return;
        const byGuild = new Map<string, typeof rows>();
        for (const r of rows) byGuild.set(r.guild, [...(byGuild.get(r.guild) ?? []), r]);
        let progressed = false;
        await Promise.all(
          [...byGuild.values()].map(async (queue) => {
            for (const r of queue) {
              try {
                await this.handOver(r.guild, JSON.parse(r.payload) as Delivery);
                this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE id = ?", r.id);
                progressed = true;
              } catch (e) {
                const n = r.attempts + 1;
                if (n >= DELIVERY_ATTEMPTS) {
                  console.error("delivery given up", r.guild, String(e));
                  this.ctx.storage.sql.exec("DELETE FROM deliveries WHERE id = ?", r.id);
                } else {
                  console.error("delivery failed", r.guild, String(e));
                  const wait = Math.min(1000 * 2 ** (n - 1), 5 * 60_000);
                  // Everything after it for this guild waits too, so order holds.
                  this.ctx.storage.sql.exec("UPDATE deliveries SET attempts = ?, due_ms = ? WHERE id = ?", n, Date.now() + wait, r.id);
                  this.ctx.storage.sql.exec("UPDATE deliveries SET due_ms = MAX(due_ms, ?) WHERE guild = ? AND id > ?", Date.now() + wait, r.guild, r.id);
                }
                return;
              }
            }
          }),
        );
        if (!progressed) return;
      }
    } finally {
      this.draining = false;
    }
  }

  private route(t: string, d: unknown): void {
    const o = d as Record<string, unknown>;
    switch (t) {
      case "READY": {
        const user = o.user as { id?: string } | undefined;
        if (user?.id && user.id !== this.botUserId) {
          this.botUserId = user.id;
          void this.ctx.storage.put("bot_user", user.id);
        }
        break;
      }
      case "GUILD_CREATE":
        if (typeof o.id === "string" && typeof o.name === "string") {
          const name = o.name;
          this.toGuild(o.id, { kind: "note_guild", name });
          void directory(this.env).forgetBotGuilds();
        }
        break;
      case "GUILD_DELETE":
        // `unavailable` means an outage, not a removal.
        if (typeof o.id === "string" && o.unavailable !== true) {
          this.toGuild(o.id, { kind: "removed" });
          void directory(this.env).forgetBotGuilds();
        }
        break;
      case "MESSAGE_CREATE": {
        const m = d as Message;
        if (!mayConcernAgents(m, this.botUserId, this.homes)) break;
        this.toGuild(m.guild_id!, { kind: "message", message: trimMessage(m) });
        break;
      }
      case "CHANNEL_DELETE":
      case "THREAD_DELETE":
        if (typeof o.guild_id === "string" && typeof o.id === "string") this.toGuild(o.guild_id, { kind: "forget_channel", channel: o.id, gone: true });
        break;
      case "CHANNEL_UPDATE":
        if (typeof o.guild_id === "string" && typeof o.id === "string") this.toGuild(o.guild_id, { kind: "forget_channel", channel: o.id, gone: false });
        break;
      case "GUILD_ROLE_DELETE":
        if (typeof o.guild_id === "string" && typeof o.role_id === "string") this.toGuild(o.guild_id, { kind: "role_deleted", role: o.role_id });
        break;
      case "GUILD_ROLE_UPDATE":
        // The @everyone role's permissions decide which channels agents may reach.
        if (typeof o.guild_id === "string") this.toGuild(o.guild_id, { kind: "forget_permissions" });
        break;
      default:
        break;
    }
  }
}
