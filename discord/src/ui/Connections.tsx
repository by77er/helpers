// A server's connections: external services' MCP servers its agents can use, each signed in with OAuth
// (nest keeps the tokens) or an API key (kept as a secret in nest). Agents spawned after a connection get it.

import { useState } from "react";
import { api, type Connection, type GuildView } from "./api";
import { Monogram } from "./App";

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** A connection's state in a word, and the tone its dot takes. */
export function connectionStatus(c: Connection): { word: string; tone: "live" | "warn" | "quiet" } {
  switch (c.status) {
    case "ready":
    case "authorized":
      return { word: "connected", tone: "live" };
    case "unauthorized":
      return { word: "needs sign-in", tone: "warn" };
    case "reauthorize":
      return { word: "sign in again", tone: "warn" };
    default:
      return { word: "unknown", tone: "quiet" };
  }
}

/**
 * Open a tab now, while the click still counts as the person's (a tab opened after an await is a popup a
 * browser blocks), and send it to the sign-in URL once the server answers. Null when the browser refused.
 */
function signInTab(): { go: (url: string) => void; close: () => void } | null {
  const w = window.open("about:blank", "_blank");
  if (!w) return null;
  w.opener = null;
  return { go: (url) => w.location.replace(url), close: () => w.close() };
}

export function Connections({ guild, view, reload }: { guild: string; view: GuildView; reload: () => Promise<void> }) {
  return (
    <>
      <p className="note">
        External services your agents can use, through their MCP servers. A prebuilt agent gets every connection that exists when it's spawned; respawn
        it to give it a newer one. A template of yours lists its own.
      </p>
      {view.connections.length > 0 && (
        <ul className="rows">
          {view.connections.map((c) => (
            <ConnectionRow key={c.entry} guild={guild} c={c} reload={reload} />
          ))}
        </ul>
      )}
      <ConnectForm guild={guild} reload={reload} />
    </>
  );
}

function ConnectionRow({ guild, c, reload }: { guild: string; c: Connection; reload: () => Promise<void> }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const s = connectionStatus(c);

  const signIn = async () => {
    setError(null);
    setLink(null);
    const tab = signInTab();
    try {
      const { authorize_url } = await api.authorize(guild, c.entry);
      if (tab) tab.go(authorize_url);
      else setLink(authorize_url);
    } catch (e) {
      tab?.close();
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <li className="row agent">
      <Monogram name={c.name} />
      <div className="row-body">
        <div className="row-line">
          <span className="row-title serif">{c.name}</span>
          <span className={`status ${s.tone}`}>
            <span className="dot" aria-hidden="true" />
            {s.word}
          </span>
        </div>
        <div className="row-meta label quiet">
          {c.removing ? "removal unfinished: remove again · " : ""}
          {host(c.url)} · {c.kind === "oauth" ? "OAuth" : "API key"} · {c.mode === "approve" ? "asks before each action" : "acts without asking"} · by {c.created_by}
        </div>
        {c.detail && c.status !== "ready" && c.status !== "authorized" && <p className="note">{c.detail}</p>}
        {link && (
          <p className="note">
            Your browser blocked the sign-in tab.{" "}
            <a href={link} target="_blank" rel="noreferrer noopener">
              Sign in to {c.name} ↗
            </a>
          </p>
        )}
        {confirm && (
          <div className="confirm">
            <span>
              Remove <strong>{c.name}</strong>? Agents lose it at once, and its sign-in is revoked.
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
                    await api.disconnect(guild, c.entry);
                    await reload();
                  } catch (e) {
                    setError(e instanceof Error ? e.message : String(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Remove
              </button>
              <button type="button" className="text-button" onClick={() => setConfirm(false)}>
                Keep
              </button>
            </div>
          </div>
        )}
        {error && <p className="note error">{error}</p>}
      </div>
      {!confirm && (
        <div className="row-actions">
          {c.kind === "oauth" && (
            <button type="button" className="text-button" onClick={() => void signIn()}>
              {c.status === "authorized" ? "Sign in again" : "Sign in ↗"}
            </button>
          )}
          <button type="button" className="text-button danger" onClick={() => setConfirm(true)}>
            Remove
          </button>
        </div>
      )}
    </li>
  );
}

function ConnectForm({ guild, reload }: { guild: string; reload: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [kind, setKind] = useState<"oauth" | "key">("oauth");
  const [key, setKey] = useState("");
  const [ask, setAsk] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ name: string; url: string } | null>(null);

  if (!open) {
    return (
      <div className="actions">
        <button type="button" className="button" onClick={() => setOpen(true)}>
          Connect a service
        </button>
      </div>
    );
  }

  return (
    <form
      className="spawn"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        setLink(null);
        const tab = kind === "oauth" ? signInTab() : null;
        try {
          const r = await api.connect(guild, { name: name.trim(), url: url.trim(), kind, ...(kind === "key" ? { key } : {}), mode: ask ? "approve" : "allow" });
          if (r.authorize_url) {
            if (tab) tab.go(r.authorize_url);
            else setLink({ name: name.trim(), url: r.authorize_url });
          } else {
            tab?.close();
          }
          if (r.error) setError(`Connected, but signing in couldn't start: ${r.error}. Try "Sign in" on it.`);
          setName("");
          setUrl("");
          setKey("");
          if (!r.error && (tab || !r.authorize_url)) setOpen(false);
          await reload();
        } catch (err) {
          tab?.close();
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="grid">
        <label className="field">
          <span className="label">Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={40} placeholder="Linear" autoComplete="off" />
        </label>
        <label className="field">
          <span className="label">MCP server URL</span>
          <input value={url} onChange={(e) => setUrl(e.target.value)} required inputMode="url" placeholder="https://mcp.example.com/mcp" autoComplete="off" />
        </label>
      </div>
      <fieldset className="kind">
        <legend className="label">Sign in with</legend>
        <div className="segmented" role="radiogroup">
          {(["oauth", "key"] as const).map((k) => (
            <label key={k} className={kind === k ? "chosen" : ""}>
              <input type="radio" name="kind" value={k} checked={kind === k} onChange={() => setKind(k)} />
              {k === "oauth" ? "OAuth" : "API key"}
            </label>
          ))}
        </div>
        <span className="hint">
          {kind === "oauth"
            ? "You approve access on the service's own page, in a new tab. nest keeps the tokens; neither this page nor the agents see them."
            : "The key is stored in nest, write-only: nobody can read it back, and agents never see it."}
        </span>
      </fieldset>
      {kind === "key" && (
        <label className="field">
          <span className="label">API key</span>
          <input type="password" value={key} onChange={(e) => setKey(e.target.value)} required autoComplete="off" />
        </label>
      )}
      <label className="check">
        <input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} />
        <span>
          Ask in Discord before each action
          <span className="hint"> Someone with Manage Server, or whoever spawned the agent, approves each call with a button.</span>
        </span>
      </label>
      <div className="actions">
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Connecting…" : "Connect"}
        </button>
        <button type="button" className="text-button" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {link && (
        <p className="note">
          Your browser blocked the sign-in tab.{" "}
          <a href={link.url} target="_blank" rel="noreferrer noopener">
            Sign in to {link.name} ↗
          </a>
        </p>
      )}
      {error && <p className="note error">{error}</p>}
    </form>
  );
}
