// One server: problems its agents reported (when there are any), its agents (state, edit, update, respawn,
// interrupt, end), its templates, its connections, and a form to spawn another. Read again every few
// seconds while something is changing (an agent spawning or leaving), and every 15 s otherwise.

import { useCallback, useEffect, useState } from "react";
import { type Agent, api, type GuildView, type Me, type Problem } from "./api";
import { Link, Monogram, SectionHead } from "./App";
import { Connections } from "./Connections";
import { ago, Field } from "./parts";
import { Templates } from "./Templates";

/** What an agent is doing, in a word, and the tone its dot takes. */
export function status(a: Agent): { word: string; tone: "live" | "busy" | "quiet" | "warn" } {
  if (a.state === "spawning") return { word: "spawning", tone: "warn" };
  if (a.state === "ending") return { word: "leaving", tone: "quiet" };
  switch (a.nest_state) {
    case "working":
      return { word: "working", tone: "busy" };
    case "idle":
      return { word: "idle", tone: "live" };
    case null:
      return { word: "unknown", tone: "quiet" };
    case "errored":
      return { word: "errored", tone: "warn" };
    default:
      return { word: a.nest_state, tone: "quiet" };
  }
}

export function Guild({ id, go }: { id: string; go: (to: string) => void; me: Me }) {
  const [view, setView] = useState<GuildView | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await api.guild(id));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  // Read again soon while an agent is spawning or leaving, or a connection waits for its sign-in (in another tab).
  const changing = !!view?.agents.some((a) => a.state !== "live") || !!view?.connections.some((c) => c.status === "unauthorized" || c.status === "reauthorize");
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, changing ? 3000 : 15000);
    return () => clearInterval(t);
  }, [load, changing]);

  if (!view) {
    return (
      <section className="intro">
        <Link to="/" go={go} className="label back">
          ← Servers
        </Link>
        {error ? <p className="note error">{error}</p> : <p className="label quiet">Loading…</p>}
      </section>
    );
  }

  return (
    <>
      <section className="intro">
        <Link to="/" go={go} className="label back">
          ← Servers
        </Link>
        <div className="guild-title">
          <Monogram name={view.guild.name} src={view.guild.icon_url} size="lg" />
          <h1 className="display small">{view.guild.name}</h1>
        </div>
        {error && <p className="note error">{error}</p>}
      </section>
      {view.problems.length > 0 && (
        <section className="section">
          <SectionHead n="!" title="Problems agents reported" meta={`${view.problems.length}`} />
          <ul className="rows">
            {view.problems.map((p) => (
              <ProblemRow key={p.id} guild={id} problem={p} reload={load} />
            ))}
          </ul>
        </section>
      )}
      <section className="section">
        <SectionHead n="01" title="Agents" meta={`${view.agents.length}`} />
        {view.agents.length === 0 ? (
          <p className="note">No agents here yet. Spawn the first one below.</p>
        ) : (
          <ul className="rows">
            {view.agents.map((a) => (
              <AgentRow key={a.name} guild={id} agent={a} view={view} reload={load} />
            ))}
          </ul>
        )}
      </section>
      <section className="section">
        <SectionHead n="02" title="Templates" meta={`${view.templates.filter((t) => t.kind === "server").length}`} />
        <Templates guild={id} view={view} reload={load} />
      </section>
      <section className="section">
        <SectionHead n="03" title="Connections" meta={`${view.connections.length}`} />
        <Connections guild={id} view={view} reload={load} />
      </section>
      <section className="section">
        <SectionHead n="04" title="Spawn an agent" />
        <SpawnForm guild={id} view={view} reload={load} />
      </section>
    </>
  );
}

/** A problem an agent reported (report_problem): who, what, how often; dismissed once dealt with. */
function ProblemRow({ guild, problem: p, reload }: { guild: string; problem: Problem; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dismiss = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.dismissProblem(guild, p.id);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="row agent">
      <Monogram name={p.agent} />
      <div className="row-body">
        <div className="row-line">
          <span className="row-title serif">{p.agent}</span>
        </div>
        <div className="template-desc">{p.text}</div>
        <div className="row-meta label quiet">
          {p.count > 1 ? `${p.count} times, first ${ago(p.first_ms)}, last ${ago(p.last_ms)}` : ago(p.last_ms)}
        </div>
        {error && <p className="note error">{error}</p>}
      </div>
      <div className="row-actions">
        <button type="button" className="text-button" disabled={busy} onClick={() => void dismiss()}>
          Dismiss
        </button>
      </div>
    </li>
  );
}

function AgentRow({ guild, agent: a, view, reload }: { guild: string; agent: Agent; view: GuildView; reload: () => Promise<void> }) {
  const [mode, setMode] = useState<"view" | "edit" | "end" | "respawn">("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [avatar, setAvatar] = useState(a.avatar_url ?? "");
  const [instructions, setInstructions] = useState(a.instructions ?? "");
  const [home, setHome] = useState(a.home_channel ?? "");
  const s = status(a);
  const title = a.template_title;
  // Its template moved on in a way it would notice.
  const behind = a.template_latest !== null && a.template_version !== null && a.template_latest > a.template_version && a.template_change !== "same" ? a.template_change : null;
  const channel = view.channels.find((c) => c.id === a.channel_id)?.name;
  const homeName = a.home_channel ? view.channels.find((c) => c.id === a.home_channel)?.name ?? "a channel" : null;
  // A channel another agent already calls home can't be this one's too.
  const takenHomes = new Map(view.agents.filter((x) => x.name !== a.name && x.home_channel).map((x) => [x.home_channel!, x.name]));
  // Its connections that still exist, by name.
  const uses = a.connections.map((e) => view.connections.find((c) => c.entry === e)?.name).filter((n): n is string => !!n);

  const act = async (fn: () => Promise<unknown>, after: "view" | "keep" = "view") => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (after === "view") setMode("view");
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="row agent">
      <Monogram name={a.name} src={a.avatar} />
      <div className="row-body">
        <div className="row-line">
          <span className="row-title serif">{a.name}</span>
          <span className={`status ${s.tone}`}>
            <span className="dot" aria-hidden="true" />
            {s.word}
          </span>
        </div>
        <div className="row-meta label quiet">
          {title.toLowerCase()}
          {a.template_version !== null ? ` v${a.template_version}` : ""}
          {behind ? ` (template now v${a.template_latest})` : ""}
          {a.template_gone ? " (template deleted)" : ""}
          {a.app_behind ? " · spawned before the bot's latest update: respawn for its new tools" : ""}
          {a.hands ? " · own sandbox" : ""}
          {homeName ? ` · home #${homeName}` : ""}
          {channel && channel !== homeName ? ` · last in #${channel}` : ""} · by {a.spawned_by ? `${a.spawned_by} for ${a.created_by}` : a.created_by} · {ago(a.created_ms)}
          {!a.role_id && a.state === "live" ? " · role deleted" : ""}
          {uses.length > 0 ? ` · uses ${uses.join(", ")}` : ""}
        </div>
        {mode === "edit" && (
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void act(() => api.edit(guild, a.name, { avatar_url: avatar, instructions, home_channel: home || null }));
            }}
          >
            <Field label="Instructions" hint="Sent to the agent as a message when they change.">
              <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={3} maxLength={1500} />
            </Field>
            <Field label="Home channel" hint="It answers every message people post there, without being pinged.">
              <select value={home} onChange={(e) => setHome(e.target.value)}>
                <option value="">None: only when pinged or replied to</option>
                {view.channels.map((c) => (
                  <option key={c.id} value={c.id} disabled={takenHomes.has(c.id)}>
                    #{c.name}
                    {takenHomes.has(c.id) ? ` (${takenHomes.get(c.id)}'s home)` : ""}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Avatar URL" hint="https; used from its next message.">
              <input value={avatar} onChange={(e) => setAvatar(e.target.value)} placeholder="https://… (blank: drawn from its name)" inputMode="url" />
            </Field>
            <div className="actions">
              <button type="submit" className="button primary" disabled={busy}>
                Save
              </button>
              <button type="button" className="text-button" onClick={() => setMode("view")}>
                Cancel
              </button>
            </div>
          </form>
        )}
        {mode === "respawn" && (
          <div className="confirm">
            <span>
              Respawn <strong>{a.name}</strong>
              {a.template_version !== null ? ` from v${a.template_latest ?? a.template_version} of its template` : " with the server's connections as they are now"}? It keeps its name,
              role, avatar and instructions, but starts a fresh conversation{a.app_behind ? ", with the bot's latest tools" : ""}.
            </span>
            <div className="actions">
              <button type="button" className="button primary" disabled={busy} onClick={() => void act(() => api.respawn(guild, a.name))}>
                Respawn
              </button>
              <button type="button" className="text-button" onClick={() => setMode("view")}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {mode === "end" && (
          <div className="confirm">
            <span>
              End <strong>{a.name}</strong> for good? Its role goes, and it forgets this server.
            </span>
            <div className="actions">
              <button type="button" className="button danger" disabled={busy} onClick={() => void act(() => api.end(guild, a.name))}>
                End
              </button>
              <button type="button" className="text-button" onClick={() => setMode("view")}>
                Keep
              </button>
            </div>
          </div>
        )}
        {error && <p className="note error">{error}</p>}
      </div>
      {mode === "view" && a.state === "live" && (
        <div className="row-actions">
          <button type="button" className="text-button" onClick={() => setMode("edit")}>
            Edit
          </button>
          {behind === "instructions" && (
            <button type="button" className="text-button" disabled={busy} onClick={() => void act(() => api.updateInstructions(guild, a.name), "keep")}>
              Update instructions
            </button>
          )}
          {!a.template_gone && (
            <button type="button" className="text-button" onClick={() => setMode("respawn")}>
              Respawn
            </button>
          )}
          {a.nest_state === "working" && (
            <button type="button" className="text-button" disabled={busy} onClick={() => void act(() => api.interrupt(guild, a.name), "keep")}>
              Interrupt
            </button>
          )}
          <button type="button" className="text-button danger" onClick={() => setMode("end")}>
            End
          </button>
        </div>
      )}
    </li>
  );
}

function SpawnForm({ guild, view, reload }: { guild: string; view: GuildView; reload: () => Promise<void> }) {
  const [template, setTemplate] = useState(view.templates[0]?.id ?? "");
  const [name, setName] = useState("");
  const [channel, setChannel] = useState(view.channels[0]?.id ?? "");
  const [instructions, setInstructions] = useState("");
  const [avatar, setAvatar] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  useEffect(() => {
    if (!channel && view.channels[0]) setChannel(view.channels[0].id);
  }, [view.channels, channel]);

  return (
    <form
      className="spawn"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        setDone(null);
        try {
          await api.spawn(guild, {
            template, name: name.trim(), channel_id: channel,
            ...(instructions.trim() ? { instructions: instructions.trim() } : {}), ...(avatar.trim() ? { avatar_url: avatar.trim() } : {}),
          });
          setDone(`${name.trim()} is on its way. It will say hello in #${view.channels.find((c) => c.id === channel)?.name ?? "the channel"}.`);
          setName("");
          setInstructions("");
          setAvatar("");
          await reload();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <fieldset className="kind">
        <legend className="label">Kind</legend>
        <div className="templates">
        {view.templates.map((t, i) => (
          <label key={t.id} className={`template ${template === t.id ? "chosen" : ""}`}>
            <input type="radio" name="template" value={t.id} checked={template === t.id} onChange={() => setTemplate(t.id)} />
            <span className="label quiet">{String(i + 1).padStart(2, "0")}</span>
            <span className="template-title serif">{t.title}</span>
            <span className="template-desc">{t.description}</span>
            {(t.hands || t.kind === "server") && (
              <span className="label quiet">{[t.kind === "server" ? `yours · v${t.version}` : "", t.hands ? "own sandbox" : ""].filter(Boolean).join(" · ")}</span>
            )}
          </label>
        ))}
        </div>
      </fieldset>
      <div className="grid">
        <Field label="Name" hint="Its role and display name. 2–32 letters, digits, spaces, - or _.">
          <input value={name} onChange={(e) => setName(e.target.value)} required minLength={2} maxLength={32} placeholder="Scout" autoComplete="off" />
        </Field>
        <Field label="Introduce it in">
          <select value={channel} onChange={(e) => setChannel(e.target.value)} required>
            {view.channels.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field label="Instructions" hint="Optional. What it should know or do here.">
        <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={3} maxLength={1500} />
      </Field>
      <Field label="Avatar URL" hint="Optional, https.">
        <input value={avatar} onChange={(e) => setAvatar(e.target.value)} placeholder="https://… (blank: drawn from its name)" inputMode="url" />
      </Field>
      <div className="actions">
        <button type="submit" className="button primary" disabled={busy || !template || !channel}>
          {busy ? "Spawning…" : "Spawn"}
        </button>
      </div>
      {error && <p className="note error">{error}</p>}
      {done && <p className="note">{done}</p>}
    </form>
  );
}
