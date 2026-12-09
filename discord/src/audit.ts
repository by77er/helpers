// What nest holds for the app that the app doesn't know about, and the other way round. Read-only: it lists the
// app's live agents and sandboxes in nest, reads each sandbox's record, and compares them with every server's
// agent rows. Served at `GET /admin/audit` (the admin token).
//
// - **Unknown agent:** live in nest, on no server's row. Nothing ends it, and a sandbox attached to it is never
//   dormant, so never destroyed by its idle TTL: the one leak that lasts.
// - **Unknown sandbox:** live in nest, on no row. Dormant ones go by their idle TTL; attached ones stay with
//   their (unknown) agent.
// - **Dormant sandbox:** a row's, with no agent attached and no VM up: destroyed by its idle TTL.
// - **Stale row:** a live row whose agent nest doesn't list as live.

import { directory, type Env, guild } from "./env";
import type { Listed, Nest } from "./nest";

export type AuditReport = {
  checked_ms: number;
  /** The servers whose rows were read: the bot's, and any a label in nest names. */
  guilds: number;
  nest: { agents: number; sandboxes: number };
  rows: { agents: number; sandboxes: number };
  unknown_agents: { agent: string; guild: string | null; name: string | null; created_ms: number | null }[];
  unknown_sandboxes: SandboxLine[];
  dormant_sandboxes: (SandboxLine & { agent_name: string })[];
  stale_rows: { guild: string; name: string; state: string; agent_id: string | null; sandbox_id: string | null }[];
};

type SandboxLine = {
  sandbox: string;
  guild: string | null;
  name: string | null;
  created_ms: number | null;
  /** Since when no agent has been attached and no VM up (absent: in use). */
  dormant_since_ms: number | null;
  /** Its own idle TTL (null: the cell's default, a day unless the cell says otherwise). */
  idle_ttl_ms: number | null;
  /** A record nest wouldn't give (it's in the listing, so most likely destroyed meanwhile). */
  unreadable?: string;
};

type Row = { guild: string; name: string; state: string; agent_id: string | null; sandbox_id: string | null };

export async function audit(env: Env, nest: Nest): Promise<AuditReport> {
  const [agents, sandboxes] = await Promise.all([nest.listLive("agent"), nest.listLive("sandbox")]);
  const labelled = (xs: Listed[]) => xs.map((x) => x.labels.guild).filter((g): g is string => !!g);
  const guilds = [...new Set([...(await directory(env).botGuilds()), ...labelled(agents), ...labelled(sandboxes)])];
  const rows: Row[] = (
    await Promise.all(guilds.map(async (g) => (await guild(env, g).list(g)).map((r) => ({ guild: g, name: r.name, state: r.state, agent_id: r.agent_id, sandbox_id: r.sandbox_id }))))
  ).flat();

  // Any row counts as knowing its agent and sandbox, an ending one included: its end job is on the way.
  const knownAgents = new Set(rows.map((r) => r.agent_id).filter(Boolean));
  const sandboxRow = new Map(rows.filter((r) => r.sandbox_id).map((r) => [r.sandbox_id!, r]));
  const liveAgents = new Set(agents.map((a) => a.id));

  const read = async (s: Listed): Promise<SandboxLine> => {
    const line = { sandbox: s.id, guild: s.labels.guild ?? null, name: s.labels.name ?? null, created_ms: s.created_ms };
    try {
      const info = await nest.getSandbox(s.id);
      return { ...line, dormant_since_ms: info.dormant_since_ms ?? null, idle_ttl_ms: info.idle_ttl_ms ?? null };
    } catch (e) {
      return { ...line, dormant_since_ms: null, idle_ttl_ms: null, unreadable: String(e instanceof Error ? e.message : e).slice(0, 200) };
    }
  };
  const lines = await Promise.all(sandboxes.map(read));

  return {
    checked_ms: Date.now(),
    guilds: guilds.length,
    nest: { agents: agents.length, sandboxes: sandboxes.length },
    rows: { agents: rows.length, sandboxes: sandboxRow.size },
    unknown_agents: agents
      .filter((a) => !knownAgents.has(a.id))
      .map((a) => ({ agent: a.id, guild: a.labels.guild ?? null, name: a.labels.name ?? null, created_ms: a.created_ms })),
    unknown_sandboxes: lines.filter((l) => !sandboxRow.has(l.sandbox)),
    dormant_sandboxes: lines.filter((l) => sandboxRow.has(l.sandbox) && l.dormant_since_ms !== null).map((l) => ({ ...l, agent_name: sandboxRow.get(l.sandbox)!.name })),
    stale_rows: rows.filter((r) => r.state === "live" && (!r.agent_id || !liveAgents.has(r.agent_id))),
  };
}
