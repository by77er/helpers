// The Discord Gateway session as a pure state machine (sans-IO): frames, timer firings and socket closes
// go in, actions come out. The Durable Object that owns the one socket (src/gateway.ts) only does the IO.
// Protocol: https://discord.com/developers/docs/events/gateway

/** GUILDS | GUILD_MESSAGES | MESSAGE_CONTENT (privileged: enable it in the developer portal). */
export const INTENTS = (1 << 0) | (1 << 9) | (1 << 15);

export const DEFAULT_GATEWAY = "wss://gateway.discord.gg";
export const GATEWAY_QUERY = "?v=10&encoding=json";

export const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export interface Payload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

/** What survives a restart of the object: enough to resume and miss nothing. */
export interface Session {
  sessionId: string | null;
  seq: number | null;
  resumeUrl: string | null;
}

export const NO_SESSION: Session = { sessionId: null, seq: null, resumeUrl: null };

/** Close codes after which reconnecting can't help: a bad token, intents, sharding or version. */
export const FATAL_CLOSES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
/** Close codes after which the session is gone and only a fresh identify works. */
export const FRESH_CLOSES = new Set([4007, 4009]);
/**
 * The code we close with when we mean to resume. Discord invalidates the session on a 1000 or 1001 close,
 * so any reconnect of ours uses a 4xxx code instead.
 */
export const RESUME_CLOSE = 4000;

export type Input =
  | { kind: "frame"; payload: Payload }
  | { kind: "heartbeat_due" }
  | { kind: "closed"; code: number };

export type Action =
  /** Send this payload on the socket. */
  | { kind: "send"; payload: Payload }
  /** (Re)arm the heartbeat timer. */
  | { kind: "heartbeat_in"; ms: number }
  /** A dispatch to hand to the app. */
  | { kind: "dispatch"; t: string; d: unknown }
  /** Close the socket (if open) and connect to `url` after `delayMs`. */
  | { kind: "reconnect"; url: string; delayMs: number }
  /** Stop for good: reconnecting can't help until an operator fixes something. */
  | { kind: "fatal"; reason: string }
  /** The session changed in a way worth persisting now (a new session, a fresh start). */
  | { kind: "persist" };

export interface CoreConfig {
  token: string;
  intents?: number;
  /** Uniform in [0, 1): the heartbeat jitter and reconnect waits. Injected so tests are deterministic. */
  random?: () => number;
}

/** The gateway URL to connect to, with the query Discord wants. */
export const gatewayUrl = (base: string) => `${base.replace(/\/+$/, "")}/${GATEWAY_QUERY}`;

export class GatewayCore {
  session: Session;
  private interval = 0;
  private awaitingAck = false;
  /** Reconnects since the last READY or RESUMED: each waits longer. */
  failures = 0;
  private readonly random: () => number;

  constructor(
    private readonly config: CoreConfig,
    session: Session = NO_SESSION,
  ) {
    this.session = { ...session };
    this.random = config.random ?? Math.random;
  }

  /** Where to connect now: the resume URL when there is a session to resume, else the default gateway. */
  connectUrl(): string {
    return gatewayUrl(this.session.sessionId && this.session.resumeUrl ? this.session.resumeUrl : DEFAULT_GATEWAY);
  }

  /** Called when a new socket is opened: no heartbeat is owed on it yet. */
  opened(): void {
    this.awaitingAck = false;
    this.interval = 0;
  }

  step(input: Input): Action[] {
    switch (input.kind) {
      case "frame":
        return this.frame(input.payload);
      case "heartbeat_due":
        return this.heartbeatDue();
      case "closed":
        return this.closed(input.code);
    }
  }

  private heartbeat(): Payload {
    return { op: OP.HEARTBEAT, d: this.session.seq };
  }

  private backoff(): number {
    // From the second failure in a row: 1 s, doubling, to 60 s, with up to a second of jitter.
    const base = Math.min(1000 * 2 ** Math.max(0, this.failures - 2), 60_000);
    return base + Math.floor(this.random() * 1000);
  }

  private reconnect(fresh: boolean, minDelayMs = 0): Action[] {
    const out: Action[] = [];
    if (fresh) {
      this.session = { ...NO_SESSION };
      out.push({ kind: "persist" });
    }
    this.failures += 1;
    out.push({ kind: "reconnect", url: this.connectUrl(), delayMs: Math.max(minDelayMs, this.failures > 1 ? this.backoff() : 0) });
    return out;
  }

  private frame(p: Payload): Action[] {
    switch (p.op) {
      case OP.HELLO: {
        const d = p.d as { heartbeat_interval?: unknown } | undefined;
        const interval = typeof d?.heartbeat_interval === "number" && d.heartbeat_interval > 0 ? d.heartbeat_interval : 41_250;
        this.interval = interval;
        this.awaitingAck = false;
        const out: Action[] = [{ kind: "heartbeat_in", ms: Math.floor(interval * this.random()) }];
        if (this.session.sessionId && this.session.seq !== null) {
          out.push({ kind: "send", payload: { op: OP.RESUME, d: { token: this.config.token, session_id: this.session.sessionId, seq: this.session.seq } } });
        } else {
          out.push({
            kind: "send",
            payload: {
              op: OP.IDENTIFY,
              d: {
                token: this.config.token,
                intents: this.config.intents ?? INTENTS,
                properties: { os: "linux", browser: "nest-discord", device: "nest-discord" },
              },
            },
          });
        }
        return out;
      }
      case OP.HEARTBEAT:
        // Discord asks for one now; the regular timer keeps running.
        return [{ kind: "send", payload: this.heartbeat() }];
      case OP.HEARTBEAT_ACK:
        this.awaitingAck = false;
        return [];
      case OP.RECONNECT:
        return this.reconnect(false);
      case OP.INVALID_SESSION:
        // `d` says whether the session may be resumed. Discord asks for a wait of 1-5 s before identifying.
        return this.reconnect(p.d !== true, 1000 + Math.floor(this.random() * 4000));
      case OP.DISPATCH: {
        const out: Action[] = [];
        if (typeof p.s === "number") this.session.seq = p.s;
        const t = typeof p.t === "string" ? p.t : null;
        if (t === "READY") {
          const d = p.d as { session_id?: unknown; resume_gateway_url?: unknown };
          this.session.sessionId = typeof d?.session_id === "string" ? d.session_id : null;
          this.session.resumeUrl = typeof d?.resume_gateway_url === "string" ? d.resume_gateway_url : null;
          this.failures = 0;
          out.push({ kind: "persist" });
        } else if (t === "RESUMED") {
          this.failures = 0;
        }
        if (t) out.push({ kind: "dispatch", t, d: p.d });
        return out;
      }
      default:
        return [];
    }
  }

  private heartbeatDue(): Action[] {
    if (this.interval === 0) return [];
    if (this.awaitingAck) {
      // No ack since the last one: the connection is a zombie. Resume on a new one.
      return this.reconnect(false);
    }
    this.awaitingAck = true;
    return [
      { kind: "send", payload: this.heartbeat() },
      { kind: "heartbeat_in", ms: this.interval },
    ];
  }

  private closed(code: number): Action[] {
    if (FATAL_CLOSES.has(code)) return [{ kind: "fatal", reason: `gateway closed with ${code}` }];
    return this.reconnect(FRESH_CLOSES.has(code));
  }
}
