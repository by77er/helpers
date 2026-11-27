// Signing in to the dashboard with Discord: OAuth2's authorization code grant, scopes `identify` and
// `guilds` (who you are, and which servers you're in with what permissions). Nothing else of the account
// is asked for. https://discord.com/developers/docs/topics/oauth2#authorization-code-grant
// - GET /auth/login: a state in a short-lived cookie, then Discord's consent screen.
// - GET /auth/callback: the state checked, the code exchanged, the session made (src/sessions.ts).
// - POST /auth/logout: the session deleted.

import { API, PERM } from "./discord";
import { type Env, sessions } from "./env";
import { SESSION_MS, type Session, type UserGuild } from "./sessions";

export const SESSION_COOKIE = "__Host-session";
const STATE_COOKIE = "__Host-oauth-state";
/** How long a session's list of servers is trusted before Discord is asked again. */
export const GUILDS_TTL_MS = 5 * 60_000;

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
export async function sha256(s: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function cookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const setCookie = (name: string, value: string, maxAgeS: number) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeS}`;

const redirect = (to: string, cookies: string[] = []) => {
  const h = new Headers({ location: to, "cache-control": "no-store" });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 302, headers: h });
};

const redirectUri = (env: Env) => `${env.PUBLIC_BASE_URL}/auth/callback`;

/** Whether the user may configure agents in a server: its owner, or Manage Server or Administrator. */
export function canManage(g: UserGuild): boolean {
  const p = BigInt(g.permissions || "0");
  return g.owner || (p & (PERM.MANAGE_GUILD | PERM.ADMINISTRATOR)) !== 0n;
}

async function token(env: Env, form: Record<string, string>): Promise<{ access_token: string; refresh_token: string; expires_in: number }> {
  const res = await fetch(`${API}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${btoa(`${env.DISCORD_APPLICATION_ID}:${env.DISCORD_CLIENT_SECRET}`)}` },
    body: new URLSearchParams(form).toString(),
  });
  if (!res.ok) throw new Error(`discord token exchange: ${res.status}`);
  return res.json();
}

async function asUser<T>(accessToken: string, path: string): Promise<{ ok: true; value: T } | { ok: false; status: number }> {
  const res = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${accessToken}` } });
  if (!res.ok) return { ok: false, status: res.status };
  return { ok: true, value: (await res.json()) as T };
}

export async function login(env: Env): Promise<Response> {
  if (!env.DISCORD_CLIENT_SECRET) return new Response("DISCORD_CLIENT_SECRET isn't set", { status: 503 });
  const state = random();
  const url = new URL("https://discord.com/oauth2/authorize");
  url.search = new URLSearchParams({ response_type: "code", client_id: env.DISCORD_APPLICATION_ID, scope: "identify guilds", state, redirect_uri: redirectUri(env), prompt: "none" }).toString();
  return redirect(url.toString(), [setCookie(STATE_COOKIE, state, 600)]);
}

export async function callback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const expected = cookie(request, STATE_COOKIE);
  const clear = setCookie(STATE_COOKIE, "", 0);
  // Denied on Discord's screen, or a callback this browser didn't start.
  if (!code || !state || !expected || state !== expected) return redirect("/?signin=failed", [clear]);
  let t;
  try {
    t = await token(env, { grant_type: "authorization_code", code, redirect_uri: redirectUri(env) });
  } catch {
    return redirect("/?signin=failed", [clear]);
  }
  const me = await asUser<{ id: string; username: string; global_name?: string | null; avatar?: string | null }>(t.access_token, "/users/@me");
  const guilds = await asUser<UserGuild[]>(t.access_token, "/users/@me/guilds");
  if (!me.ok || !guilds.ok) return redirect("/?signin=failed", [clear]);
  const id = random();
  const now = Date.now();
  const s: Session = {
    id_hash: await sha256(id), user_id: me.value.id, username: me.value.username, global_name: me.value.global_name ?? null, avatar: me.value.avatar ?? null,
    access_token: t.access_token, refresh_token: t.refresh_token, token_expires_ms: now + t.expires_in * 1000,
    guilds: JSON.stringify(guilds.value.map(slimGuild)), guilds_ms: now, expires_ms: now + SESSION_MS,
  };
  await sessions(env).create(s);
  return redirect("/", [clear, setCookie(SESSION_COOKIE, id, SESSION_MS / 1000)]);
}

const slimGuild = (g: UserGuild): UserGuild => ({ id: g.id, name: g.name, icon: g.icon ?? null, owner: !!g.owner, permissions: String(g.permissions ?? "0") });

export async function logout(request: Request, env: Env): Promise<Response> {
  const id = cookie(request, SESSION_COOKIE);
  if (id) await sessions(env).delete(await sha256(id));
  return new Response(null, { status: 204, headers: { "set-cookie": setCookie(SESSION_COOKIE, "", 0) } });
}

/** A signed-in user: who they are and the servers they're in, fresh within GUILDS_TTL_MS. */
export interface Viewer {
  id: string;
  username: string;
  global_name: string | null;
  avatar: string | null;
  guilds: UserGuild[];
}

/**
 * The request's signed-in user, or null. Their servers are read again once the cached list is older than
 * GUILDS_TTL_MS (refreshing the access token when it has expired), so losing Manage Server in a server
 * takes effect here within minutes. A token Discord no longer honours ends the session.
 */
export async function viewer(request: Request, env: Env): Promise<Viewer | null> {
  const id = cookie(request, SESSION_COOKIE);
  if (!id) return null;
  const hash = await sha256(id);
  const store = sessions(env);
  const s = await store.get(hash);
  if (!s) return null;
  let guilds = JSON.parse(s.guilds) as UserGuild[];
  const now = Date.now();
  if (now - s.guilds_ms > GUILDS_TTL_MS) {
    let access = s.access_token;
    if (now > s.token_expires_ms - 60_000) {
      try {
        const t = await token(env, { grant_type: "refresh_token", refresh_token: s.refresh_token });
        access = t.access_token;
        await store.update(hash, { access_token: t.access_token, refresh_token: t.refresh_token, token_expires_ms: now + t.expires_in * 1000 });
      } catch {
        await store.delete(hash);
        return null;
      }
    }
    const r = await asUser<UserGuild[]>(access, "/users/@me/guilds");
    if (r.ok) {
      guilds = r.value.map(slimGuild);
      await store.update(hash, { guilds: JSON.stringify(guilds), guilds_ms: now });
    } else if (r.status === 401) {
      await store.delete(hash);
      return null;
    }
    // Anything else (a rate limit, an outage): the cached list stands until the next read.
  }
  return { id: s.user_id, username: s.username, global_name: s.global_name, avatar: s.avatar, guilds };
}
