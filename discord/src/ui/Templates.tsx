// A server's own templates: kinds of agent its admins write, each save a new version. Agents keep the version
// they were spawned from (nest copies a template into an agent at spawn); the agent rows say when theirs is
// behind, and offer an update (new instructions only) or a respawn.

import { useState } from "react";
import { api, type Connection, type Effort, type GuildView, type Model, type Template, type TemplateSpec } from "./api";
import { Monogram } from "./App";
import { ago, Field } from "./parts";

const MODELS: { id: Model; label: string }[] = [
  { id: "default", label: "Default" },
  { id: "sonnet", label: "Sonnet" },
  { id: "opus", label: "Opus" },
  { id: "haiku", label: "Haiku" },
  { id: "fable", label: "Fable" },
];

const EFFORTS: { id: Effort | "default"; label: string }[] = [
  { id: "default", label: "Default" },
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra high" },
  { id: "max", label: "Max" },
];

const BLANK: TemplateSpec = { title: "", description: "", instructions: "", model: "default", web: true, tasks: true, timers: true, sandbox: false, server: false, spawning: false, connections: [] };

/** What an agent from a spec can use, in a phrase: the parts that set it apart. */
export function toolsOf(spec: TemplateSpec, connections: Connection[]): string {
  const parts = ["Discord"];
  if (spec.web) parts.push("web");
  if (spec.tasks) parts.push("task list");
  if (spec.timers) parts.push("timers");
  if (spec.sandbox) parts.push("own sandbox");
  if (spec.server) parts.push("manages the server");
  if (spec.spawning) parts.push("spawns agents");
  for (const c of spec.connections) {
    const name = connections.find((x) => x.entry === c.entry)?.name;
    if (name) parts.push(c.ask ? `${name} (asks)` : name);
  }
  return parts.join(", ");
}

export function Templates({ guild, view, reload }: { guild: string; view: GuildView; reload: () => Promise<void> }) {
  const own = view.templates.filter((t) => t.kind === "server");
  const [creating, setCreating] = useState(false);
  return (
    <>
      <p className="note">
        Kinds of agent of your own, beside the four built in. Each save is a new version; agents keep the one they were spawned from, and show when
        theirs is behind.
      </p>
      {own.length > 0 && (
        <ul className="rows">
          {own.map((t) => (
            <TemplateRow key={t.id} guild={guild} t={t} view={view} reload={reload} />
          ))}
        </ul>
      )}
      {creating ? (
        <TemplateForm
          guild={guild}
          view={view}
          onDone={async () => {
            setCreating(false);
            await reload();
          }}
          onCancel={() => setCreating(false)}
        />
      ) : (
        <div className="actions">
          <button type="button" className="button" onClick={() => setCreating(true)}>
            New template
          </button>
        </div>
      )}
    </>
  );
}

function TemplateRow({ guild, t, view, reload }: { guild: string; t: Template; view: GuildView; reload: () => Promise<void> }) {
  const [mode, setMode] = useState<"view" | "edit" | "delete">("view");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model = MODELS.find((m) => m.id === t.spec.model)!.label;
  const agents = t.agents ?? 0;
  return (
    <li className="row agent">
      <Monogram name={t.title} />
      <div className="row-body">
        <div className="row-line">
          <span className="row-title serif">{t.title}</span>
          <span className="label quiet">v{t.version}</span>
        </div>
        {t.description && <div className="template-desc">{t.description}</div>}
        <div className="row-meta label quiet">
          {model}
          {t.spec.effort ? ` (${EFFORTS.find((e) => e.id === t.spec.effort)?.label.toLowerCase()} effort)` : ""} · {toolsOf(t.spec, view.connections)} · {agents === 0 ? "no agents" : agents === 1 ? "1 agent" : `${agents} agents`}
          {t.behind ? ` (${t.behind} on an older version)` : ""}
          {t.updated_by ? ` · saved by ${t.updated_by} ${ago(t.updated_ms ?? 0)}` : ""}
        </div>
        {mode === "edit" && (
          <TemplateForm
            guild={guild}
            view={view}
            editing={t}
            onDone={async () => {
              setMode("view");
              await reload();
            }}
            onCancel={() => setMode("view")}
          />
        )}
        {mode === "delete" && (
          <div className="confirm">
            <span>
              Delete <strong>{t.title}</strong>? Nothing new spawns from it; {agents ? "its agents keep running." : "no agent uses it."}
            </span>
            <div className="actions">
              <button
                type="button"
                className="button danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await api.deleteTemplate(guild, t.id);
                    await reload();
                  } catch (e) {
                    setError(e instanceof Error ? e.message : String(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Delete
              </button>
              <button type="button" className="text-button" onClick={() => setMode("view")}>
                Keep
              </button>
            </div>
          </div>
        )}
        {error && <p className="note error">{error}</p>}
      </div>
      {mode === "view" && (
        <div className="row-actions">
          <button type="button" className="text-button" onClick={() => setMode("edit")}>
            Edit
          </button>
          <button type="button" className="text-button danger" onClick={() => setMode("delete")}>
            Delete
          </button>
        </div>
      )}
    </li>
  );
}

/** Make a template (from a starting point) or save a new version of one. */
function TemplateForm({
  guild, view, editing, onDone, onCancel,
}: { guild: string; view: GuildView; editing?: Template; onDone: () => Promise<void>; onCancel: () => void }) {
  const usable = view.connections.filter((c) => !c.removing);
  const [spec, setSpec] = useState<TemplateSpec>(() => {
    const s = editing?.spec ?? view.templates.find((t) => t.kind === "prebuilt")?.spec ?? BLANK;
    // Only connections the server still has.
    return { ...s, connections: s.connections.filter((c) => usable.some((u) => u.entry === c.entry)) };
  });
  const [from, setFrom] = useState(editing ? editing.id : (view.templates.find((t) => t.kind === "prebuilt")?.id ?? ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof TemplateSpec>(k: K, v: TemplateSpec[K]) => setSpec((s) => ({ ...s, [k]: v }));
  const connMode = (entry: string) => {
    const c = spec.connections.find((x) => x.entry === entry);
    return c ? (c.ask ? "ask" : "on") : "off";
  };
  const setConn = (entry: string, mode: "off" | "on" | "ask") =>
    setSpec((s) => {
      const rest = s.connections.filter((c) => c.entry !== entry);
      const next = mode === "off" ? rest : [...rest, { entry, ask: mode === "ask" }];
      // In the server's order, as the server keeps them.
      return { ...s, connections: usable.filter((u) => next.some((c) => c.entry === u.entry)).map((u) => next.find((c) => c.entry === u.entry)!) };
    });

  return (
    <form
      className={editing ? "inline-form" : "spawn"}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        try {
          await api.saveTemplate(guild, spec, editing ? { id: editing.id, base: editing.version ?? 0 } : undefined);
          await onDone();
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      {!editing && (
        <Field label="Start from" hint="A copy to edit: the built-in kinds, or one of yours.">
          <select
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
              const t = view.templates.find((x) => x.id === e.target.value);
              const base = t ? { ...t.spec, title: t.kind === "server" ? `${t.spec.title} copy` : t.spec.title } : BLANK;
              setSpec({ ...base, connections: base.connections.filter((c) => usable.some((u) => u.entry === c.entry)) });
            }}
          >
            {view.templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
                {t.kind === "server" ? ` (yours, v${t.version})` : ""}
              </option>
            ))}
            <option value="">Blank</option>
          </select>
        </Field>
      )}
      <div className="grid">
        <Field label="Name" hint="How people pick it when they spawn.">
          <input value={spec.title} onChange={(e) => set("title", e.target.value)} required maxLength={40} placeholder="Support desk" autoComplete="off" />
        </Field>
        <Field label="Description" hint="Optional. One line.">
          <input value={spec.description} onChange={(e) => set("description", e.target.value)} maxLength={120} placeholder="Answers customer questions from the docs." autoComplete="off" />
        </Field>
      </div>
      <Field label="Instructions" hint={`Its role, added to what every agent is told about Discord. ${spec.instructions.length}/4000.`}>
        <textarea value={spec.instructions} onChange={(e) => set("instructions", e.target.value)} rows={6} maxLength={4000} required />
      </Field>
      <fieldset className="kind">
        <legend className="label">Model</legend>
        <div className="segmented" role="radiogroup">
          {MODELS.map((m) => (
            <label key={m.id} className={spec.model === m.id ? "chosen" : ""}>
              <input type="radio" name={`model-${editing?.id ?? "new"}`} value={m.id} checked={spec.model === m.id} onChange={() => set("model", m.id)} />
              {m.label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="kind">
        <legend className="label">Effort</legend>
        <div className="segmented" role="radiogroup">
          {EFFORTS.map((e) => (
            <label key={e.id} className={(spec.effort ?? "default") === e.id ? "chosen" : ""}>
              <input
                type="radio"
                name={`effort-${editing?.id ?? "new"}`}
                value={e.id}
                checked={(spec.effort ?? "default") === e.id}
                onChange={() => set("effort", e.id === "default" ? undefined : e.id)}
              />
              {e.label}
            </label>
          ))}
        </div>
        <p className="hint">How hard it thinks before answering: higher is slower and costs more.</p>
      </fieldset>
      <fieldset className="kind">
        <legend className="label">Tools</legend>
        <div className="checks">
          <label className="check">
            <input type="checkbox" checked={spec.web} onChange={(e) => set("web", e.target.checked)} />
            <span>
              Web search and fetch
              <span className="hint">Looks things up and reads pages.</span>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" checked={spec.tasks} onChange={(e) => set("tasks", e.target.checked)} />
            <span>
              Task list
              <span className="hint">Keeps track of multi-step work.</span>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" checked={spec.timers} onChange={(e) => set("timers", e.target.checked)} />
            <span>
              Timers
              <span className="hint">Reminders and follow-ups that wake it later.</span>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" checked={spec.sandbox} onChange={(e) => set("sandbox", e.target.checked)} />
            <span>
              Own sandbox
              <span className="hint">A Linux microVM with a shell and files, to write and run code.</span>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" checked={!!spec.server} onChange={(e) => set("server", e.target.checked)} />
            <span>
              Manages the server
              <span className="hint">Channels, threads, roles, members, invites and events, as an administrator. Deleting, permissions, giving roles and moderation wait for an admin's approval.</span>
            </span>
          </label>
          <label className="check">
            <input type="checkbox" checked={!!spec.spawning} onChange={(e) => set("spawning", e.target.checked)} />
            <span>
              Spawns agents
              <span className="hint">Brings in more agents, from templates that give them no more than it has, and proposes new templates for an admin to approve.</span>
            </span>
          </label>
        </div>
      </fieldset>
      <fieldset className="kind">
        <legend className="label">Connections</legend>
        {usable.length === 0 ? (
          <span className="hint">This server has no connections yet: add one under Connections.</span>
        ) : (
          <ul className="picks">
            {usable.map((c) => (
              <li key={c.entry} className="pick">
                <span className="pick-name">
                  {c.name}
                  <span className="hint">
                    {" "}
                    {c.mode === "approve" ? "asks before each action for every agent (change that on the connection)" : "acts without asking unless set to ask here"}
                  </span>
                </span>
                <div className="segmented" role="radiogroup" aria-label={c.name}>
                  {(["off", "on", "ask"] as const).map((m) => (
                    <label key={m} className={connMode(c.entry) === m ? "chosen" : ""}>
                      <input type="radio" name={`conn-${editing?.id ?? "new"}-${c.entry}`} checked={connMode(c.entry) === m} onChange={() => setConn(c.entry, m)} />
                      {m === "off" ? "Off" : m === "on" ? (c.mode === "approve" ? "On (asks)" : "On") : "Ask every call"}
                    </label>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </fieldset>
      <p className="hint">Its agents get: {toolsOf(spec, usable)}.</p>
      <div className="actions">
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Saving…" : editing ? `Save as v${(editing.version ?? 0) + 1}` : "Create template"}
        </button>
        <button type="button" className="text-button" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {editing && (editing.agents ?? 0) > 0 && <p className="hint">Its agents keep their version: update or respawn them under Agents.</p>}
      {error && <p className="note error">{error}</p>}
    </form>
  );
}
