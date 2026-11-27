// The dashboard: sign in with Discord, pick a server you manage, and configure its agents.
// Three views: signed out, your servers, one server. Routing is the URL's path (/, /g/<id>).

import { useCallback, useEffect, useState } from "react";
import { ApiError, api, type Me } from "./api";
import { Guild } from "./Guild";
import { Orbit } from "./Orbit";

/** The current path, kept in step with pushState and the back button. */
export function usePath(): [string, (to: string) => void] {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const on = () => setPath(window.location.pathname);
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  const go = useCallback((to: string) => {
    window.history.pushState(null, "", to);
    setPath(to);
    window.scrollTo(0, 0);
  }, []);
  return [path, go];
}

/** An in-app link: a real anchor (new tabs work), navigated without a reload. */
export function Link({ to, go, children, className }: { to: string; go: (to: string) => void; children: React.ReactNode; className?: string }) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        go(to);
      }}
    >
      {children}
    </a>
  );
}

export function Monogram({ name, src, size = "md" }: { name: string; src?: string | null; size?: "sm" | "md" | "lg" }) {
  const [broken, setBroken] = useState(false);
  if (src && !broken) return <img className={`mono-mark ${size}`} src={src} alt="" onError={() => setBroken(true)} />;
  return (
    <span className={`mono-mark ${size}`} aria-hidden="true">
      {name.trim().charAt(0).toUpperCase() || "·"}
    </span>
  );
}

export function App() {
  const [me, setMe] = useState<Me | null | "signed-out">(null);
  const [error, setError] = useState<string | null>(null);
  const [path, go] = usePath();

  useEffect(() => {
    api.me().then(setMe, (e: unknown) => {
      if (e instanceof ApiError && e.status === 401) setMe("signed-out");
      else setError(e instanceof Error ? e.message : String(e));
    });
  }, []);

  if (error) return <Frame><p className="note error">{error}</p></Frame>;
  if (me === null) return <Frame><p className="label quiet">Loading…</p></Frame>;
  if (me === "signed-out") return <SignIn />;

  const guildId = /^\/g\/(\d{1,25})\/?$/.exec(path)?.[1];
  return (
    <Frame me={me} go={go}>
      {guildId ? <Guild id={guildId} go={go} me={me} /> : <Servers me={me} go={go} />}
    </Frame>
  );
}

function Frame({ me, go, children }: { me?: Me; go?: (to: string) => void; children: React.ReactNode }) {
  return (
    <div className="page">
      <header className="masthead">
        {go ? (
          <Link to="/" go={go} className="wordmark">
            <Orbit size={18} /> nest <span className="quiet">/ discord</span>
          </Link>
        ) : (
          <span className="wordmark">
            <Orbit size={18} /> nest <span className="quiet">/ discord</span>
          </span>
        )}
        {me && (
          <div className="who">
            <Monogram name={me.user.global_name ?? me.user.username} src={me.user.avatar_url} size="sm" />
            <span className="label">{me.user.username}</span>
            <button
              type="button"
              className="text-button"
              onClick={async () => {
                await api.logout().catch(() => null);
                window.location.assign("/");
              }}
            >
              Sign out
            </button>
          </div>
        )}
      </header>
      <main>{children}</main>
      <footer className="colophon label quiet">Durable agents on nest · each one a role you can ping</footer>
    </div>
  );
}

function SignIn() {
  const failed = new URLSearchParams(window.location.search).get("signin") === "failed";
  return (
    <div className="page">
      <main className="hero">
        <Orbit size={120} className="hero-mark" />
        <p className="label">nest / discord</p>
        <h1 className="display">Agents that live in your server.</h1>
        <p className="lede">
          Spawn an agent, give it a name, and it joins the conversation as itself. Ping its role to talk to it. It keeps working, and remembers, between
          messages.
        </p>
        <a className="button primary" href="/auth/login">
          Continue with Discord
        </a>
        <p className="label quiet">We ask only who you are and which servers you're in.</p>
        {failed && <p className="note error">Signing in didn't finish. Try again.</p>}
      </main>
    </div>
  );
}

function Servers({ me, go }: { me: Me; go: (to: string) => void }) {
  return (
    <>
      <section className="intro">
        <h1 className="display small">Your servers</h1>
        <p className="lede">The servers you own or have Manage Server in. Add the bot to one to give it agents.</p>
      </section>
      <section className="section">
        <SectionHead n="01" title="Servers" meta={`${me.guilds.length}`} />
        {me.guilds.length === 0 ? (
          <p className="note">You don't manage any servers yet.</p>
        ) : (
          <ul className="rows">
            {me.guilds.map((g) => (
              <li key={g.id} className="row">
                <Monogram name={g.name} src={g.icon_url} />
                <span className="row-title">{g.name}</span>
                {g.bot ? (
                  <Link to={`/g/${g.id}`} go={go} className="row-action">
                    Configure →
                  </Link>
                ) : (
                  <a className="row-action quiet" href={g.invite_url} target="_blank" rel="noreferrer">
                    Add the bot ↗
                  </a>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

export function SectionHead({ n, title, meta }: { n: string; title: string; meta?: string }) {
  return (
    <div className="section-head">
      <span className="label">{n}</span>
      <h2>{title}</h2>
      {meta !== undefined && <span className="label quiet">{meta}</span>}
    </div>
  );
}
