import { describe, expect, it } from "vitest";
import { type Action, GatewayCore, INTENTS, OP } from "../../src/gateway-core";

const core = (session?: ConstructorParameters<typeof GatewayCore>[1]) => new GatewayCore({ token: "tok", random: () => 0.5 }, session);
const sends = (a: Action[]) => a.filter((x) => x.kind === "send").map((x) => (x as Extract<Action, { kind: "send" }>).payload);
const hello = { kind: "frame" as const, payload: { op: OP.HELLO, d: { heartbeat_interval: 40_000 } } };
const ready = (seq = 1) => ({
  kind: "frame" as const,
  payload: { op: OP.DISPATCH, t: "READY", s: seq, d: { session_id: "sess", resume_gateway_url: "wss://resume.discord.gg", user: { id: "bot" } } },
});

describe("GatewayCore", () => {
  it("identifies with the app's intents on a fresh session, and heartbeats after a jittered first wait", () => {
    const c = core();
    const out = c.step(hello);
    expect(out[0]).toEqual({ kind: "heartbeat_in", ms: 20_000 });
    const [identify] = sends(out);
    expect(identify).toMatchObject({ op: OP.IDENTIFY, d: { token: "tok", intents: INTENTS } });
    // GUILDS, GUILD_MESSAGES, MESSAGE_CONTENT.
    expect(INTENTS).toBe(1 | 512 | 32768);
  });

  it("records READY's session and resume URL, and resumes with them on the next connection", () => {
    const c = core();
    c.step(hello);
    const out = c.step(ready(5));
    expect(out).toContainEqual({ kind: "persist" });
    expect(out).toContainEqual({ kind: "dispatch", t: "READY", d: expect.objectContaining({ session_id: "sess" }) });
    c.step({ kind: "frame", payload: { op: OP.DISPATCH, t: "MESSAGE_CREATE", s: 9, d: {} } });
    expect(c.session).toEqual({ sessionId: "sess", seq: 9, resumeUrl: "wss://resume.discord.gg" });
    expect(c.connectUrl()).toBe("wss://resume.discord.gg/?v=10&encoding=json");
    // A restarted object built from the persisted session resumes rather than identifies.
    const again = core(c.session);
    again.opened();
    expect(sends(again.step(hello))[0]).toEqual({ op: OP.RESUME, d: { token: "tok", session_id: "sess", seq: 9 } });
  });

  it("sends a heartbeat with the last seq, and reconnects to resume when the previous one was never acked", () => {
    const c = core();
    c.step(hello);
    c.step(ready(3));
    const first = c.step({ kind: "heartbeat_due" });
    expect(sends(first)).toEqual([{ op: OP.HEARTBEAT, d: 3 }]);
    expect(first).toContainEqual({ kind: "heartbeat_in", ms: 40_000 });
    c.step({ kind: "frame", payload: { op: OP.HEARTBEAT_ACK } });
    expect(sends(c.step({ kind: "heartbeat_due" }))).toHaveLength(1);
    // No ack this time: a zombie connection.
    const zombie = c.step({ kind: "heartbeat_due" });
    expect(zombie).toEqual([{ kind: "reconnect", url: "wss://resume.discord.gg/?v=10&encoding=json", delayMs: 0 }]);
    expect(c.session.sessionId).toBe("sess");
  });

  it("answers Discord's heartbeat request at once", () => {
    const c = core();
    c.step(hello);
    expect(sends(c.step({ kind: "frame", payload: { op: OP.HEARTBEAT } }))).toEqual([{ op: OP.HEARTBEAT, d: null }]);
  });

  it("starts over on a session Discord says can't be resumed, after its 1-5 s wait", () => {
    const c = core();
    c.step(hello);
    c.step(ready());
    const out = c.step({ kind: "frame", payload: { op: OP.INVALID_SESSION, d: false } });
    expect(out[0]).toEqual({ kind: "persist" });
    const r = out[1] as Extract<Action, { kind: "reconnect" }>;
    expect(r.url).toBe("wss://gateway.discord.gg/?v=10&encoding=json");
    expect(r.delayMs).toBeGreaterThanOrEqual(1000);
    expect(r.delayMs).toBeLessThanOrEqual(5000);
    expect(c.session.sessionId).toBeNull();
  });

  it("keeps the session for a resumable invalid session and for op 7", () => {
    const c = core();
    c.step(hello);
    c.step(ready());
    expect(c.step({ kind: "frame", payload: { op: OP.RECONNECT } })[0]).toMatchObject({ kind: "reconnect", url: expect.stringContaining("resume") });
    expect(c.step({ kind: "frame", payload: { op: OP.INVALID_SESSION, d: true } })[0]).toMatchObject({ kind: "reconnect", url: expect.stringContaining("resume") });
  });

  it("stops for good on a close it can't recover from, and identifies afresh after a session timeout", () => {
    const c = core();
    c.step(hello);
    c.step(ready());
    expect(c.step({ kind: "closed", code: 4004 })).toEqual([{ kind: "fatal", reason: "gateway closed with 4004" }]);
    expect(c.step({ kind: "closed", code: 4014 })[0]?.kind).toBe("fatal");
    const fresh = c.step({ kind: "closed", code: 4009 });
    expect(fresh[0]).toEqual({ kind: "persist" });
    expect(c.session.sessionId).toBeNull();
  });

  it("backs off on repeated failures, and resets once READY or RESUMED arrives", () => {
    const c = core();
    const delays = [1, 2, 3, 4, 5, 6, 7, 8].map(() => (c.step({ kind: "closed", code: 1006 })[0] as Extract<Action, { kind: "reconnect" }>).delayMs);
    expect(delays[0]).toBe(0);
    expect(delays[1]).toBe(1500);
    expect(delays[2]).toBe(2500);
    expect(delays[7]).toBe(60_500);
    c.step(hello);
    c.step({ kind: "frame", payload: { op: OP.DISPATCH, t: "RESUMED", s: 2, d: {} } });
    expect(c.failures).toBe(0);
  });
});
