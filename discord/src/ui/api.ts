// The page's client of the Worker's JSON API (src/api.ts): same origin, the session cookie, JSON both ways.

export interface Me {
  user: { id: string; username: string; global_name: string | null; avatar_url: string | null };
  guilds: { id: string; name: string; icon_url: string | null; bot: boolean; invite_url: string }[];
}

export interface Agent {
  name: string;
  template: string;
  /** The app's own: spawning, live or ending. */
  state: "spawning" | "live" | "ending";
  /** nest's: idle, working, … (null when nest didn't say). */
  nest_state: string | null;
  hands: boolean;
  role_id: string | null;
  /** Its own avatar, as set; null when it uses the generated one. */
  avatar_url: string | null;
  /** What it posts with: its own avatar or the generated one. */
  avatar: string;
  instructions: string | null;
  created_by: string;
  /** The agent that spawned it (null: a person did, `created_by`). */
  spawned_by: string | null;
  created_ms: number;
  channel_id: string | null;
  /** Where it gets every message people post, not only pings (null: none). */
  home_channel: string | null;
  /** The connections it was spawned with (entries). */
  connections: string[];
  /** Its template's name, as of the version it runs. */
  template_title: string;
  /** For a server template: the version it runs, the latest, and what moving to it takes (null: a prebuilt). */
  template_version: number | null;
  template_latest: number | null;
  template_change: "same" | "instructions" | "respawn" | null;
  /** Its server template was deleted: it can't be respawned from it. */
  template_gone: boolean;
  /** Spawned by an older version of the bot, whose tools or prompt have changed since: a respawn catches it up. */
  app_behind: boolean;
}

export interface Connection {
  entry: string;
  name: string;
  url: string;
  kind: "oauth" | "key" | "identity";
  mode: "approve" | "allow";
  /** OAuth: the scopes it asks for (empty: what the service asks for). */
  scopes: string[];
  /** OAuth: it signs in with a client of its own, registered at the service. */
  own_client: boolean;
  status: "ready" | "authorized" | "unauthorized" | "reauthorize" | "unknown";
  detail: string | null;
  /** Its removal didn't finish: Remove again. No template can use it. */
  removing: boolean;
  created_by: string;
  created_ms: number;
}

export type Model = "default" | "sonnet" | "opus" | "haiku" | "fable";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** What a template says: the server's own, or a prebuilt one's as a starting point. */
export interface TemplateSpec {
  title: string;
  description: string;
  instructions: string;
  model: Model;
  /** Absent: Claude Code's default. */
  effort?: Effort;
  web: boolean;
  tasks: boolean;
  timers: boolean;
  sandbox: boolean;
  /** Makes and manages channels and threads (absent in versions saved before it: off). */
  server?: boolean;
  /** Spawns agents and proposes templates (absent in versions saved before it: off). */
  spawning?: boolean;
  connections: { entry: string; ask: boolean }[];
}

export interface Template {
  id: string;
  /** `prebuilt`: the app's own, read-only; `server`: this server's, versioned. */
  kind: "prebuilt" | "server";
  title: string;
  description: string;
  hands: boolean;
  version: number | null;
  spec: TemplateSpec;
  updated_by?: string;
  updated_ms?: number;
  /** Agents running it, and how many of those run an older version. */
  agents?: number;
  behind?: number;
}

export interface GuildView {
  guild: { id: string; name: string; icon_url: string | null };
  agents: Agent[];
  templates: Template[];
  channels: { id: string; name: string }[];
  connections: Connection[];
  /** What agents reported broken, the latest first. */
  problems: Problem[];
  /** The "Telegram pins" connection's URL, when the app has a Telegram bot. */
  telegram_url: string | null;
}

export interface Problem {
  id: number;
  agent: string;
  text: string;
  /** Times reported. */
  count: number;
  first_ms: number;
  last_ms: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? {} : { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : null;
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string } | null)?.error ?? `request failed (${res.status})`);
  return data as T;
}

const agentPath = (guild: string, name: string) => `/api/guilds/${guild}/agents/${encodeURIComponent(name)}`;

export const api = {
  me: () => call<Me>("GET", "/api/me"),
  guild: (id: string) => call<GuildView>("GET", `/api/guilds/${id}`),
  spawn: (id: string, b: { template: string; name: string; channel_id: string; instructions?: string; avatar_url?: string }) => call<{ ok: true }>("POST", `/api/guilds/${id}/agents`, b),
  edit: (id: string, name: string, b: { avatar_url?: string; instructions?: string; home_channel?: string | null }) => call<{ ok: true }>("PATCH", agentPath(id, name), b),
  end: (id: string, name: string) => call<{ ok: true }>("DELETE", agentPath(id, name)),
  interrupt: (id: string, name: string) => call<{ ok: true }>("POST", `${agentPath(id, name)}/interrupt`),
  respawn: (id: string, name: string) => call<{ ok: true }>("POST", `${agentPath(id, name)}/respawn`),
  updateInstructions: (id: string, name: string) => call<{ ok: true }>("POST", `${agentPath(id, name)}/update`),
  /** A new template, or a new version of `template` edited from version `base`. */
  saveTemplate: (id: string, spec: TemplateSpec, template?: { id: string; base: number }) =>
    call<{ id: string; version: number }>(template ? "PUT" : "POST", `/api/guilds/${id}/templates${template ? `/${template.id}` : ""}`, template ? { ...spec, base_version: template.base } : spec),
  deleteTemplate: (id: string, template: string) => call<{ ok: true }>("DELETE", `/api/guilds/${id}/templates/${template}`),
  logout: () => call<null>("POST", "/auth/logout"),
  connect: (id: string, b: { name: string; url: string; kind: "oauth" | "key" | "identity"; key?: string; mode: "approve" | "allow"; client_id?: string; client_secret?: string; scopes?: string[]; authorize_params?: Record<string, string> }) =>
    call<{ entry: string; authorize_url: string | null; error?: string }>("POST", `/api/guilds/${id}/connections`, b),
  authorize: (id: string, entry: string) => call<{ authorize_url: string }>("POST", `/api/guilds/${id}/connections/${entry}/authorize`),
  setConnectionMode: (id: string, entry: string, mode: "approve" | "allow") => call<{ ok: true }>("PATCH", `/api/guilds/${id}/connections/${entry}`, { mode }),
  disconnect: (id: string, entry: string) => call<{ ok: true }>("DELETE", `/api/guilds/${id}/connections/${entry}`),
  dismissProblem: (id: string, problem: number) => call<{ ok: true }>("DELETE", `/api/guilds/${id}/problems/${problem}`),
};
