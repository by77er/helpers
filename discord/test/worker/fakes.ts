// Fakes of nest's client interface, Discord's REST API and Discord's Gateway, behind the global fetch that
// the Worker and its Durable Objects share with the tests. Every call is recorded. Also: signers for
// Discord's interactions, nest's events and nest's Nest-Identity tokens, with the per-run keys
// vitest.config.ts makes.

import { env } from "cloudflare:test";
import { sign as signWebhook } from "../../src/nest-webhook";

export const BOT = "https://bot.test";
export const NEST = "https://nest.test";
export const CLIENT = "cli_bot";
export const APP_ID = "100";
export const BOT_USER = "999";
const VIEW = String(1 << 10);
const APP_CAPABILITIES = ["discord/discord", "discord/server", "discord/agents"];

export interface Call {
  method: string;
  url: URL;
  body: any;
  headers: Headers;
}

export interface FakeChannel {
  id: string;
  type: number;
  guild_id: string;
  name: string;
  parent_id?: string;
  topic?: string | null;
  permission_overwrites?: { id: string; type: number; allow: string; deny: string }[];
  thread_metadata?: { archived?: boolean; locked?: boolean; auto_archive_duration?: number };
}

let seq = 0;
/** The channel each webhook the bot made posts to. */
const webhookChannels = new Map<string, string>();
const next = (p: string) => `${p}${++seq}`;

export const TG_BOT = "nest_test_bot";

export const state = {
  calls: [] as Call[],
  /** Telegram's side: the chats the bot is in (with what's pinned), what it sent, its webhook, chats that refuse it. */
  telegram: {
    chats: new Map<string, { id: number; type: string; title?: string; username?: string; pinned_message?: any }>(),
    sent: [] as { chat_id: string; text: string; reply_parameters?: { message_id: number } }[],
    webhook: null as { url: string; secret_token: string; allowed_updates: string[] } | null,
    /** Chats Telegram answers 403 for: the bot was removed while nobody told it. */
    refuse: new Set<string>(),
    /** Basic groups that became supergroups: getChat on the old id answers 400, naming the new one. */
    migrated: new Map<string, string>(),
    /** Each group's admins, by `<chat>/<user>`. */
    admins: new Set<string>(),
    /** While set, getChatMember fails (Telegram down). */
    failMember: false,
    /** Each group's creator, by `<chat>/<user>`. */
    creators: new Set<string>(),
    /** Runs as getChat is asked, before it answers (to move things meanwhile). */
    onGetChat: null as ((chat: string) => Promise<void>) | null,
  },
  agents: new Map<string, { agent: string; owner: string; client: string; labels: Record<string, string>; template: string; sandbox?: string; ended?: boolean; created_ms?: number }>(),
  /** nest's sandboxes: `ended` once destroyed (an end with `destroy_sandbox`, or a DELETE). */
  sandboxes: new Map<string, { sandbox: string; labels: Record<string, string>; ended?: boolean; created_ms: number }>(),
  /** The most rows a page of `GET /v1/agents` or `/v1/sandboxes` holds, whatever `limit` asks. */
  listPage: 100,
  idem: new Map<string, string>(),
  channels: new Map<string, FakeChannel>(),
  history: new Map<string, unknown[]>(),
  /** While set, Discord refuses pins (403, Missing Permissions): the bot lacks Pin Messages. */
  refusePins: false,
  /** While set, Discord refuses every server-management write (403, Missing Permissions): the bot isn't an administrator. */
  refuseManage: false,
  /** Server-management writes to fail (503) before they succeed again: Discord down for a while. */
  failManage: 0,
  /** Every server's owner (alice, the tests' administrator, unless a test says otherwise). */
  owner: "7",
  /** Channel deletes Discord does but whose answer is lost (503) before they answer again. */
  loseDeletes: 0,
  /** Each server's roles besides @everyone. */
  roles: new Map<string, { id: string; name: string; permissions: string; color?: number; hoist?: boolean; mentionable?: boolean; managed?: boolean; position: number }[]>(),
  /** @everyone's permissions by server, where a test changed them (else view_channel). */
  everyone: new Map<string, string>(),
  /** Members by `<guild>/<user>`. */
  members: new Map<string, { user: { id: string; username: string; global_name?: string }; nick?: string | null; roles: string[]; joined_at: string; communication_disabled_until?: string | null }>(),
  /** Bans as `<guild>/<user>`. */
  bans: new Set<string>(),
  /** Scheduled events by id. */
  events: new Map<string, any>(),
  /** Webhook execute answers to fail with before succeeding (status, code, retry_after). */
  failExecute: [] as { status: number; code?: number; retry_after?: number }[],
  gateway: [] as GatewaySocket[],
  /** nest's catalog of the client's namespace: templates and capabilities as written. */
  catalog: { templates: new Map<string, any>(), capabilities: new Map<string, any>() },
  /** The client's secrets' values, by name (nest never answers them; the tests read them here). */
  secrets: new Map<string, string>(),
  /** nest's OAuth state of each `{authorize}` capability, by catalog name. */
  nestOAuth: new Map<string, "unauthorized" | "authorized" | "reauthorize">(),
  /** Agent creates to fail (503, retryable) before they succeed again. */
  failCreates: 0,
  /** While set, nest refuses every agent create for good (403) with this message. */
  refuseCreates: null as string | null,
  /** nest refuses every capability write (400), as for one outside the grant. */
  refuseCapabilities: false,
  /** Template writes to fail (503, retryable) before they succeed again. */
  failTemplatePuts: 0,
  /** While set, nest holds every agent create until it resolves (a slow nest). */
  holdCreates: null as Promise<void> | null,
  /** While set, awaited before `GET /channels/<id>` answers (to act while the bot is between its awaits). */
  onChannelGet: null as (() => Promise<void>) | null,
  /** `GET /guilds/<id>` to fail (500) this many times. */
  failGuild: 0,
  /** Discord's CDN: attachment bytes by path (`https://cdn.discordapp.com<path>`). */
  cdn: new Map<string, Uint8Array>(),
  /** Messages `GET /channels/<c>/messages/<id>` answers, by `<c>/<id>`. */
  messages: new Map<string, unknown>(),
  /** Servers the bot is in (`GET /users/@me/guilds` with the bot's token). */
  botGuilds: new Set<string>(),
  /** Discord accounts by OAuth code: who signs in with it, and their servers. */
  oauth: new Map<string, OAuthUser>(),
  /** nest's files, by id: whose they are, and which way they went (`in`: uploaded by the client). */
  files: new Map<string, { agent: string; name: string; type: string; bytes: Uint8Array; direction: "in" | "out" }>(),
  /** While false, nest has no files routes (a nest from before files): they answer 404. */
  filesRoute: true,
  /** File uploads to fail (503, retryable) before they succeed again. */
  failUploads: 0,
  /** Inbox posts to fail (503, retryable) before they succeed again. */
  failInbox: 0,
};

/** A file the agent published from its sandbox (publish_file), as nest keeps it. */
export function publishedFile(agent: string, name: string, bytes: Uint8Array, type = "application/octet-stream"): string {
  const id = next("fil_");
  state.files.set(id, { agent, name, type, bytes, direction: "out" });
  return id;
}

/** Bytes of `n` (a pattern, so a test can tell files apart). */
export const bytesOf = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

export interface OAuthUser {
  user: { id: string; username: string; global_name?: string; avatar?: string | null };
  guilds: { id: string; name: string; icon: string | null; owner: boolean; permissions: string }[];
}

/** The account a user token belongs to (`ut_<code>`, or a refreshed `ut_<code>_r<n>`). */
const oauthOf = (auth: string | null) => state.oauth.get(/^Bearer ut_([^_]+)/.exec(auth ?? "")?.[1] ?? "");

export function reset(): void {
  state.calls.length = 0;
  state.telegram.chats.clear();
  state.telegram.sent.length = 0;
  state.telegram.refuse.clear();
  state.telegram.migrated.clear();
  state.telegram.admins.clear();
  state.telegram.creators.clear();
  state.telegram.failMember = false;
  state.telegram.onGetChat = null;
  state.failCreates = 0;
  state.refuseCreates = null;
  state.refuseCapabilities = false;
  state.failTemplatePuts = 0;
  state.failExecute.length = 0;
  state.refusePins = false;
  state.refuseManage = false;
  state.failManage = 0;
  state.loseDeletes = 0;
  state.owner = "7";
  state.everyone.clear();
  state.roles.clear();
  state.members.clear();
  state.events.clear();
  state.onChannelGet = null;
  state.failGuild = 0;
  state.bans.clear();
  state.gateway.length = 0;
  state.filesRoute = true;
  state.failUploads = 0;
  state.failInbox = 0;
  state.listPage = 100;
}

/** A text channel in `guild`; `hidden` denies @everyone the view. */
export function channel(guild: string, id: string, name: string, o: { hidden?: boolean; type?: number; parent?: string } = {}): FakeChannel {
  const c: FakeChannel = {
    id, type: o.type ?? 0, guild_id: guild, name, ...(o.parent ? { parent_id: o.parent } : {}),
    permission_overwrites: o.hidden ? [{ id: guild, type: 0, allow: "0", deny: VIEW }] : [],
  };
  state.channels.set(id, c);
  return c;
}

export const callsTo = (method: string, path: RegExp | string) =>
  state.calls.filter((c) => c.method === method && (typeof path === "string" ? c.url.pathname === path : path.test(c.url.pathname)));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const empty = () => new Response(null, { status: 204 });

/** One connection to the fake Gateway: the test plays Discord's side. */
export class GatewaySocket {
  received: any[] = [];
  closed: number | null = null;
  constructor(
    readonly url: URL,
    readonly server: WebSocket,
  ) {
    server.accept();
    server.addEventListener("message", (e) => this.received.push(JSON.parse(e.data as string)));
    server.addEventListener("close", (e) => {
      this.closed = e.code;
    });
  }
  send(p: unknown): void {
    this.server.send(JSON.stringify(p));
  }
}

async function nest(method: string, url: URL, body: any, headers: Headers): Promise<Response> {
  const p = url.pathname;
  if (p === "/.well-known/jwks.json") return json({ keys: [{ ...JSON.parse(env.TEST_NEST_PUBLIC_KEY), kid: "k1" }] });
  if (headers.get("authorization") !== `Bearer ${env.NEST_CLIENT_TOKEN}`) return json({ error: { code: "unauthorized", message: "", retryable: false } }, 401);
  const key = headers.get("idempotency-key");
  if (method === "POST" && p === "/v1/sandboxes") {
    const id = (key && state.idem.get(key)) || next("sbx_");
    if (key) state.idem.set(key, id);
    if (!state.sandboxes.has(id)) state.sandboxes.set(id, { sandbox: id, labels: body.labels ?? {}, created_ms: Date.now() });
    return json({ sandbox: id, state: "placing" }, 201);
  }
  if (method === "GET" && (p === "/v1/agents" || p === "/v1/sandboxes")) {
    // Live only (the bot asks for nothing else), paged by an index cursor.
    const kind = p === "/v1/agents" ? "agent" : "sandbox";
    const live = kind === "agent"
      ? [...state.agents.values()].filter((a) => !a.ended).map((a) => ({ agent: a.agent, labels: a.labels, created_ms: a.created_ms ?? 0 }))
      : [...state.sandboxes.values()].filter((x) => !x.ended).map((x) => ({ sandbox: x.sandbox, labels: x.labels, created_ms: x.created_ms }));
    const from = Number(url.searchParams.get("cursor") ?? 0);
    const size = Math.min(Number(url.searchParams.get("limit") ?? 100), state.listPage);
    const end = from + size;
    return json({ [kind === "agent" ? "agents" : "sandboxes"]: live.slice(from, end), next_cursor: end < live.length ? String(end) : null });
  }
  const sm = /^\/v1\/sandboxes\/([^/]+)$/.exec(p);
  if (sm) {
    const x = state.sandboxes.get(sm[1]!);
    if (!x || x.ended) return json({ error: { code: "unknown_sandbox", message: "", retryable: false } }, 404);
    if (method === "DELETE") {
      x.ended = true;
      return json({ sandbox: x.sandbox, destroyed: true });
    }
    if (method === "GET") {
      // Dormant while no live agent is attached (the fake has no VMs).
      const attached = [...state.agents.values()].some((a) => !a.ended && a.sandbox === x.sandbox);
      return json({ sandbox: x.sandbox, labels: x.labels, ...(attached ? {} : { dormant_since_ms: x.created_ms }) });
    }
  }
  if (method === "POST" && p === "/v1/agents") {
    if (state.holdCreates) await state.holdCreates;
    if (state.refuseCreates) return json({ error: { code: "forbidden", message: state.refuseCreates, retryable: false } }, 403);
    if (state.failCreates > 0) {
      state.failCreates--;
      return json({ error: { code: "internal", message: "busy", retryable: true } }, 503);
    }
    // A server template's version must still be in the catalog (nest expands it at create).
    if (/-v\d+$/.test(body.template) && !state.catalog.templates.has(body.template)) return json({ error: { code: "not_found", message: `no template ${body.template}`, retryable: false } }, 404);
    const id = (key && state.idem.get(key)) || next("agt_");
    if (key) state.idem.set(key, id);
    const a = { agent: id, owner: CLIENT, client: CLIENT, labels: body.labels, template: body.template, ...(body.sandbox ? { sandbox: body.sandbox } : {}), created_ms: Date.now() };
    if (!state.agents.has(id)) state.agents.set(id, a);
    return json({ ...a, state: "starting" }, 201);
  }
  let m = /^\/v1\/agents\/([^/]+)$/.exec(p);
  if (method === "GET" && m) {
    const a = state.agents.get(m[1]!);
    return a ? json(a) : json({ error: { code: "unknown_agent", message: "", retryable: false } }, 404);
  }
  m = /^\/v1\/agents\/([^/]+)\/files(?:\/([^/]+))?$/.exec(p);
  if (m) {
    if (!state.filesRoute) return json({ error: { code: "not_found", message: `no route ${method} ${p}`, retryable: false } }, 404);
    if (!state.agents.has(m[1]!)) return json({ error: { code: "unknown_agent", message: "", retryable: false } }, 404);
    if (method === "POST" && !m[2]) {
      if (state.failUploads > 0) {
        state.failUploads--;
        return json({ error: { code: "internal", message: "busy", retryable: true } }, 503);
      }
      const bytes = body as Uint8Array;
      if (bytes.length > 25 * 1024 * 1024) return json({ error: { code: "too_large", message: "over 25 MiB", retryable: false } }, 413);
      const known = key && state.idem.get(`file:${m[1]}:${key}`);
      const id = known || next("fil_");
      if (key) state.idem.set(`file:${m[1]}:${key}`, id);
      const name = url.searchParams.get("name") ?? "file";
      state.files.set(id, { agent: m[1]!, name, type: headers.get("content-type") ?? "application/octet-stream", bytes, direction: "in" });
      return json({ file: { id, name, size: bytes.length, sha256: "0".repeat(64) } }, 201);
    }
    if (method === "GET" && m[2]) {
      const f = state.files.get(decodeURIComponent(m[2]));
      // Only the agent's own: another agent's file is as unknown as a missing one.
      if (!f || f.agent !== m[1]) return json({ error: { code: "not_found", message: "no such file", retryable: false } }, 404);
      return new Response(f.bytes as Uint8Array<ArrayBuffer>, {
        headers: { "content-type": f.type, "content-length": String(f.bytes.length), "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` },
      });
    }
  }
  m = /^\/v1\/agents\/([^/]+)\/(inbox|stop|interrupt|asks\/[^/]+\/answer)$/.exec(p);
  if (method === "POST" && m) {
    if (!state.agents.has(m[1]!)) return json({ error: { code: "unknown_agent", message: "", retryable: false } }, 404);
    if (m[2] === "stop" && body?.end) {
      // nest destroys a sandbox the client made once its agent is gone (`destroy_sandbox`).
      const a = state.agents.get(m[1]!)!;
      a.ended = true;
      const x = body.destroy_sandbox && a.sandbox ? state.sandboxes.get(a.sandbox) : undefined;
      if (x) x.ended = true;
    }
    if (m[2] === "inbox" && state.failInbox > 0) {
      state.failInbox--;
      return json({ error: { code: "internal", message: "busy", retryable: true } }, 503);
    }
    if (m[2] === "inbox" && body.files !== undefined) {
      const ok = Array.isArray(body.files) && body.files.length <= 10 && body.files.every((f: string) => state.files.get(f)?.agent === m![1] && state.files.get(f)?.direction === "in");
      if (!ok) return json({ error: { code: "invalid_message", message: "files must be up to 10 of this agent's uploaded files", retryable: false } }, 400);
    }
    return json({ ok: true });
  }
  m = /^\/v1\/catalog\/(templates|capabilities)\/([^/]+)\/([^/]+)(\/oauth)?$/.exec(p);
  if (m) {
    const kind = m[1] as "templates" | "capabilities";
    const name = `${m[2]}/${m[3]}`;
    if (m[4]) {
      const cap = state.catalog.capabilities.get(name);
      if (method === "DELETE") {
        state.nestOAuth.delete(name);
        return json({ revoked: [] });
      }
      if (!cap) return json({ error: { code: "not_found", message: `no mcp capability ${name}`, retryable: false } }, 404);
      if (!cap.mcp?.auth?.authorize) return json({ error: { code: "invalid_message", message: `${name}'s auth isn't {authorize: true}`, retryable: false } }, 409);
      if (method === "GET") return json({ ref: `client-oauth:${CLIENT}:${m[3]}`, status: state.nestOAuth.get(name) ?? "unauthorized" });
      return json({ authorize_url: `https://as.test/authorize?for=${encodeURIComponent(name)}`, expires_ms: Date.now() + 600_000 });
    }
    if (method === "PUT") {
      if (kind === "capabilities" && state.refuseCapabilities) return json({ error: { code: "invalid_message", message: `capability ${name}: refused`, retryable: false } }, 400);
      if (kind === "templates") {
        if (state.failTemplatePuts > 0) {
          state.failTemplatePuts--;
          return json({ error: { code: "internal", message: "busy", retryable: true } }, 503);
        }
        for (const c of body.capabilities as string[]) {
          // The app's own (written by setup, which most tests skip) exist; a connection must have been written.
          if (c.includes("/") && !APP_CAPABILITIES.includes(c) && !state.catalog.capabilities.has(c)) return json({ error: { code: "invalid_message", message: `unknown capability ${c}`, retryable: false } }, 400);
        }
      }
      state.catalog[kind].set(name, body);
      return json(body);
    }
    if (method === "DELETE") {
      if (!state.catalog[kind].has(name)) return json({ error: { code: "not_found", message: name, retryable: false } }, 404);
      if (kind === "capabilities") {
        for (const [t, tpl] of state.catalog.templates) if ((tpl.capabilities as string[]).includes(name)) return json({ error: { code: "conflict", message: `template ${t} lists ${name}`, retryable: false } }, 409);
        state.nestOAuth.delete(name);
      }
      state.catalog[kind].delete(name);
      return new Response(null, { status: 204 });
    }
  }
  m = /^\/v1\/clients\/self\/secrets\/([^/]+)$/.exec(p);
  if (m) {
    if (method === "PUT") {
      state.secrets.set(m[1]!, body.value);
      return json({ name: m[1], size: body.value.length });
    }
    if (method === "DELETE") return state.secrets.delete(m[1]!) ? new Response(null, { status: 204 }) : json({ error: { code: "not_found", message: m[1], retryable: false } }, 404);
  }
  if (method === "PUT" && p === "/v1/clients/self/webhook") return json({ webhook: body.url, secret: "whsec_new" });
  return json({ error: { code: "not_found", message: p, retryable: false } }, 404);
}

async function discord(method: string, url: URL, body: any, headers: Headers): Promise<Response> {
  const p = url.pathname.replace(/^\/api\/v10/, "");
  let m: RegExpExecArray | null;
  if (p === "/oauth2/token" && method === "POST") {
    const f = new URLSearchParams(body as string);
    if (headers.get("authorization") !== `Basic ${btoa(`${APP_ID}:${env.DISCORD_CLIENT_SECRET}`)}`) return json({ error: "invalid_client" }, 401);
    if (f.get("grant_type") === "authorization_code") {
      if (!state.oauth.has(f.get("code") ?? "") || f.get("redirect_uri") !== `${BOT}/auth/callback`) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: `ut_${f.get("code")}`, refresh_token: `rt_${f.get("code")}`, expires_in: 604800, token_type: "Bearer" });
    }
    const code = /^rt_(.+)$/.exec(f.get("refresh_token") ?? "")?.[1];
    if (f.get("grant_type") === "refresh_token" && code && state.oauth.has(code)) return json({ access_token: `ut_${code}_r`, refresh_token: `rt_${code}`, expires_in: 604800 });
    return json({ error: "invalid_grant" }, 400);
  }
  if (p === "/users/@me" && method === "GET") {
    const u = oauthOf(headers.get("authorization"));
    return u ? json(u.user) : json({ code: 0, message: "401: Unauthorized" }, 401);
  }
  if (p === "/users/@me/guilds" && method === "GET") {
    if (headers.get("authorization") === `Bot ${env.DISCORD_BOT_TOKEN}`) return json([...state.botGuilds].map((id) => ({ id, name: `Server ${id}`, icon: null })));
    const u = oauthOf(headers.get("authorization"));
    return u ? json(u.guilds) : json({ code: 0, message: "401: Unauthorized" }, 401);
  }
  if ((m = /^\/channels\/(\d+)$/.exec(p)) && method === "GET") {
    if (state.onChannelGet) await state.onChannelGet();
    const c = state.channels.get(m[1]!);
    return c ? json(c) : json({ code: 10003, message: "Unknown Channel" }, 404);
  }
  const manage = () =>
    state.refuseManage ? json({ code: 50013, message: "Missing Permissions" }, 403) : state.failManage > 0 && state.failManage-- ? json({ message: "Service Unavailable" }, 503) : null;
  if ((m = /^\/channels\/(\d+)$/.exec(p)) && (method === "PATCH" || method === "DELETE")) {
    const c = state.channels.get(m[1]!);
    if (!c) return json({ code: 10003, message: "Unknown Channel" }, 404);
    const refused = manage();
    if (refused) return refused;
    if (method === "DELETE") {
      state.channels.delete(c.id);
      if (state.loseDeletes > 0 && state.loseDeletes--) return json({ message: "Service Unavailable" }, 503);
      return json(c);
    }
    const { archived, locked, auto_archive_duration, rate_limit_per_user: _r, ...rest } = body;
    Object.assign(c, rest);
    if (rest.parent_id === null) delete c.parent_id;
    if (archived !== undefined || locked !== undefined || auto_archive_duration !== undefined) {
      c.thread_metadata = { ...c.thread_metadata, ...(archived !== undefined ? { archived } : {}), ...(locked !== undefined ? { locked } : {}), ...(auto_archive_duration !== undefined ? { auto_archive_duration } : {}) };
    }
    return json(c);
  }
  if ((m = /^\/guilds\/(\d+)\/channels$/.exec(p)) && method === "POST") {
    const refused = manage();
    if (refused) return refused;
    const c: FakeChannel = { id: next("6"), type: body.type, guild_id: m[1]!, name: body.type === 0 ? String(body.name).toLowerCase().replace(/\s+/g, "-") : body.name, ...(body.parent_id ? { parent_id: body.parent_id } : {}), topic: body.topic ?? null,
      // Made in a category without overwrites of its own: Discord copies the category's.
      permission_overwrites: body.permission_overwrites ?? (body.parent_id ? [...(state.channels.get(body.parent_id)?.permission_overwrites ?? [])] : []) };
    state.channels.set(c.id, c);
    return json(c, 201);
  }
  if ((m = /^\/channels\/(\d+)(?:\/messages\/(\d+))?\/threads$/.exec(p)) && method === "POST") {
    const parent = state.channels.get(m[1]!);
    if (!parent) return json({ code: 10003, message: "Unknown Channel" }, 404);
    const refused = manage();
    if (refused) return refused;
    if (m[2] && !state.messages.has(`${m[1]}/${m[2]}`)) return json({ code: 10008, message: "Unknown Message" }, 404);
    // A thread from a message takes the message's id.
    const t: FakeChannel = { id: m[2] ?? next("6"), type: body.type ?? 11, guild_id: parent.guild_id, name: body.name, parent_id: parent.id, thread_metadata: { archived: false, locked: false } };
    state.channels.set(t.id, t);
    return json(t, 201);
  }
  if ((m = /^\/guilds\/(\d+)\/threads\/active$/.exec(p)) && method === "GET") {
    return json({ threads: [...state.channels.values()].filter((c) => c.guild_id === m![1] && [10, 11, 12].includes(c.type) && !c.thread_metadata?.archived) });
  }
  if ((m = /^\/channels\/(\d+)\/webhooks$/.exec(p))) {
    if (method === "GET") return json([{ id: "77", application_id: "someone-else" }]);
    const id = next("8");
    webhookChannels.set(id, m[1]!);
    return json({ id, token: next("tok"), application_id: APP_ID, channel_id: m[1] });
  }
  if ((m = /^\/channels\/(\d+)\/messages$/.exec(p)) && method === "GET") return json(state.history.get(m[1]!) ?? []);
  if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(p)) && method === "GET") {
    const msg = state.messages.get(`${m[1]}/${m[2]}`);
    return msg ? json(msg) : json({ code: 10008, message: "Unknown Message" }, 404);
  }
  if (/^\/channels\/\d+\/messages\/\d+\/reactions\/.+\/@me$/.test(p) && method === "PUT") return empty();
  if ((m = /^\/webhooks\/(\d+)\/([^/]+)$/.exec(p)) && method === "POST") {
    const fail = state.failExecute.shift();
    if (fail) return json({ code: fail.code ?? 0, message: "nope", ...(fail.retry_after !== undefined ? { retry_after: fail.retry_after } : {}) }, fail.status);
    const files = (body.files ?? []) as SentFile[];
    // An unboosted server's upload limit, and every file named in `attachments` by its field's index.
    if (files.reduce((n, f) => n + f.bytes.length, 0) > 10 * 1024 * 1024) return json({ code: 40005, message: "Request entity too large" }, 413);
    const named = (body.attachments ?? []) as { id: number; filename: string }[];
    if (files.some((f) => !named.some((a) => f.field === `files[${a.id}]` && a.filename === f.name))) return json({ code: 50035, message: "Invalid Form Body" }, 400);
    if (!body.content && !files.length) return json({ code: 50006, message: "Cannot send an empty message" }, 400);
    let threadId = url.searchParams.get("thread_id") ?? "";
    if (body.thread_name) {
      // A forum post: a new thread in the webhook's channel, started by this message.
      const forum = state.channels.get(webhookChannels.get(m[1]!) ?? "");
      if (!forum || forum.type !== 15) return json({ code: 220001, message: "Webhooks posted to forum channels must have a thread_name or thread_id" }, 400);
      threadId = next("6");
      state.channels.set(threadId, { id: threadId, type: 11, guild_id: forum.guild_id, name: body.thread_name, parent_id: forum.id, thread_metadata: { archived: false } });
    }
    const posted = next("5");
    postedId.set(body as object, posted);
    return json({
      id: posted, channel_id: threadId, content: body.content, webhook_id: m[1], author: { id: m[1], username: body.username },
      attachments: files.map((f, i) => ({ id: String(i), filename: f.name, size: f.bytes.length })),
    });
  }
  if (/^\/webhooks\/\d+\/[^/]+\/messages\/@original$/.test(p) && method === "PATCH") return json({ id: "1" });
  if ((m = /^\/webhooks\/\d+\/[^/]+\/messages\/(\d+)$/.exec(p)) && method === "PATCH") return json({ id: m[1], content: body.content });
  if (/^\/channels\/\d+\/messages\/pins\/\d+$/.test(p) && (method === "PUT" || method === "DELETE")) {
    return state.refusePins ? json({ code: 50013, message: "Missing Permissions" }, 403) : empty();
  }
  if ((m = /^\/guilds\/(\d+)\/roles$/.exec(p))) {
    const roles = state.roles.get(m[1]!) ?? [];
    if (method === "POST") {
      const refused = body.permissions === "0" ? null : manage();
      if (refused) return refused;
      const r = { id: next("3"), name: body.name, permissions: body.permissions ?? VIEW, color: body.color ?? 0, hoist: !!body.hoist, mentionable: !!body.mentionable, position: roles.length + 1 };
      state.roles.set(m[1]!, [...roles, r]);
      return json(r);
    }
    return json([{ id: m[1], name: "@everyone", permissions: state.everyone.get(m[1]!) ?? VIEW, position: 0 }, ...roles]);
  }
  if ((m = /^\/guilds\/(\d+)\/roles\/(\d+)$/.exec(p))) {
    const roles = state.roles.get(m[1]!) ?? [];
    const r = roles.find((x) => x.id === m![2]);
    if (method === "DELETE") {
      if (r) state.roles.set(m[1]!, roles.filter((x) => x !== r));
      return empty();
    }
    if (method === "PATCH") {
      const refused = manage();
      if (refused) return refused;
      if (m[2] === m[1]) {
        if (body.permissions !== undefined) state.everyone.set(m[1]!, body.permissions);
        return json({ id: m[1], name: "@everyone", permissions: state.everyone.get(m[1]!) ?? VIEW, position: 0 });
      }
      if (!r) return json({ code: 10011, message: "Unknown Role" }, 404);
      Object.assign(r, body);
      return json(r);
    }
  }
  if ((m = /^\/guilds\/(\d+)\/members\/(\d+)(?:\/roles\/(\d+))?$/.exec(p))) {
    const key = `${m[1]}/${m[2]}`;
    const mem = state.members.get(key);
    if (method !== "GET") {
      const refused = manage();
      if (refused) return refused;
    }
    if (!mem) return json({ code: 10007, message: "Unknown Member" }, 404);
    if (m[3]) {
      mem.roles = method === "PUT" ? [...new Set([...mem.roles, m[3]])] : mem.roles.filter((r) => r !== m![3]);
      return empty();
    }
    if (method === "PATCH") Object.assign(mem, body);
    if (method === "DELETE") {
      state.members.delete(key);
      return empty();
    }
    return json(mem);
  }
  if ((m = /^\/guilds\/(\d+)\/bans\/(\d+)$/.exec(p))) {
    const refused = manage();
    if (refused) return refused;
    const key = `${m[1]}/${m[2]}`;
    if (method === "PUT") {
      state.bans.add(key);
      state.members.delete(key);
      return empty();
    }
    return state.bans.delete(key) ? empty() : json({ code: 10026, message: "Unknown Ban" }, 404);
  }
  if ((m = /^\/channels\/(\d+)\/permissions\/(\d+)$/.exec(p))) {
    const refused = manage();
    if (refused) return refused;
    const c = state.channels.get(m[1]!);
    if (!c) return json({ code: 10003, message: "Unknown Channel" }, 404);
    const rest = (c.permission_overwrites ?? []).filter((o) => o.id !== m![2]);
    c.permission_overwrites = method === "PUT" ? [...rest, { id: m[2]!, type: body.type, allow: body.allow, deny: body.deny }] : rest;
    return empty();
  }
  if ((m = /^\/channels\/(\d+)\/messages\/(\d+)$/.exec(p)) && method === "DELETE") {
    const refused = manage();
    if (refused) return refused;
    return state.messages.delete(`${m[1]}/${m[2]}`) ? empty() : json({ code: 10008, message: "Unknown Message" }, 404);
  }
  if ((m = /^\/channels\/(\d+)\/invites$/.exec(p)) && method === "POST") {
    return json({ code: `inv${next("")}`, expires_at: body.max_age ? new Date(Date.now() + body.max_age * 1000).toISOString() : null });
  }
  if ((m = /^\/guilds\/(\d+)\/scheduled-events(?:\/(\d+))?$/.exec(p))) {
    const e = m[2] ? state.events.get(m[2]) : undefined;
    if (method === "GET" && !m[2]) return json([...state.events.values()].filter((x) => x.guild_id === m![1]));
    if (method === "POST") {
      const ev = { id: next("9"), guild_id: m[1], status: 1, ...body };
      state.events.set(ev.id, ev);
      return json(ev);
    }
    if (!e) return json({ code: 10070, message: "Unknown Guild Scheduled Event" }, 404);
    if (method === "PATCH") return json(Object.assign(e, body));
    if (method === "DELETE") {
      state.events.delete(e.id);
      return empty();
    }
  }
  if ((m = /^\/guilds\/(\d+)$/.exec(p)) && state.failGuild > 0) {
    state.failGuild--;
    return json({ code: 0, message: "down" }, 500);
  }
  if ((m = /^\/guilds\/(\d+)$/.exec(p))) return json({ id: m[1], name: "Test Server", owner_id: state.owner });
  if ((m = /^\/guilds\/(\d+)\/channels$/.exec(p))) return json([...state.channels.values()].filter((c) => c.guild_id === m![1]));
  if (/^\/applications\/\d+\/commands$/.test(p) && method === "PUT") return json(body);
  if (p === "/applications/@me" && method === "PATCH") return json({ id: APP_ID, ...body });
  return json({ code: 0, message: `fake has no ${method} ${p}` }, 404);
}

/** A file a multipart request carried: its form field (`files[n]`), name, type and bytes. */
export interface SentFile {
  field: string;
  name: string;
  type: string;
  bytes: Uint8Array;
}

/**
 * A request's body as the fakes read it: multipart/form-data as its `payload_json` with the files beside it
 * (`files`), a nest file upload as its bytes, anything else as JSON (or text when it isn't).
 */
async function bodyOf(req: Request, url: URL): Promise<any> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const type = req.headers.get("content-type") ?? "";
  if (type.startsWith("multipart/form-data")) {
    const form = await req.formData();
    const files: SentFile[] = [];
    for (const [field, v] of form.entries()) {
      if (typeof v !== "string") files.push({ field, name: (v as File).name, type: (v as File).type, bytes: new Uint8Array(await (v as File).arrayBuffer()) });
    }
    return { ...JSON.parse(String(form.get("payload_json") ?? "{}")), files };
  }
  if (url.host === "nest.test" && /\/files$/.test(url.pathname)) return new Uint8Array(await req.arrayBuffer());
  const text = await req.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

/** Telegram's Bot API: the methods the bot uses, for the token the tests configure. */
async function telegram(url: URL, body: any): Promise<Response> {
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const fail = (status: number, description: string, parameters?: unknown) => Response.json({ ok: false, error_code: status, description, ...(parameters ? { parameters } : {}) }, { status });
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
  if (!m || m[1] !== env.TELEGRAM_BOT_TOKEN) return fail(401, "Unauthorized");
  const t = state.telegram;
  switch (m[2]) {
    case "getMe":
      return ok({ id: 4242, is_bot: true, first_name: "Pins", username: TG_BOT });
    case "setWebhook":
      t.webhook = body;
      return ok(true);
    case "getChat": {
      const id = String(body.chat_id);
      await t.onGetChat?.(id);
      if (t.migrated.has(id)) return fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: Number(t.migrated.get(id)) });
      if (t.refuse.has(id)) return fail(403, "Forbidden: bot was kicked from the supergroup chat");
      const c = t.chats.get(id);
      return c ? ok(c) : fail(400, "Bad Request: chat not found");
    }
    case "getChatMember": {
      if (t.failMember) return fail(502, "Bad Gateway");
      const k = `${body.chat_id}/${body.user_id}`;
      return ok({ status: t.creators.has(k) ? "creator" : t.admins.has(k) ? "administrator" : "member", user: { id: body.user_id } });
    }
    case "sendMessage":
      t.sent.push({ chat_id: String(body.chat_id), text: body.text, reply_parameters: body.reply_parameters });
      return ok({ message_id: 1, date: 1, chat: { id: Number(body.chat_id), type: "supergroup" } });
    default:
      return fail(404, "Not Found");
  }
}

/** One update from Telegram, POSTed to /hooks/telegram with the secret setup gave it (or `secret`). */
export async function telegramUpdate(update: Record<string, unknown>, secret?: string): Promise<Response> {
  const { SELF } = await import("cloudflare:test");
  const { webhookSecret } = await import("../../src/telegram");
  return SELF.fetch(`${BOT}/hooks/telegram`, {
    method: "POST", body: JSON.stringify(update),
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret ?? (await webhookSecret(env.TELEGRAM_BOT_TOKEN!)) },
  });
}

/** The id each webhook post was given, by its recorded body (so a test clicks the message as Discord would send it). */
export const postedId = new WeakMap<object, string>();

export function install(): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    const body = await bodyOf(req, url);
    state.calls.push({ method: req.method, url, body, headers: req.headers });
    if (url.host === "nest.test") return nest(req.method, url, body, req.headers);
    if (url.host === "discord.com") return discord(req.method, url, body, req.headers);
    if (url.host === "api.telegram.org") return telegram(url, body);
    if (url.host === "cdn.discordapp.com") {
      const bytes = state.cdn.get(url.pathname);
      return bytes ? new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-length": String(bytes.length) } }) : new Response("gone", { status: 404 });
    }
    if (url.host.endsWith("discord.gg") && req.headers.get("upgrade") === "websocket") {
      const pair = new WebSocketPair();
      state.gateway.push(new GatewaySocket(url, pair[1]));
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    throw new Error(`no fake for ${req.method} ${url}`);
  }) as typeof fetch;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** An interaction as Discord sends it, signed. */
export async function interact(body: unknown, o: { badSignature?: boolean } = {}): Promise<Response> {
  const { SELF } = await import("cloudflare:test");
  const text = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("jwk", JSON.parse(env.TEST_DISCORD_PRIVATE_KEY), { name: "Ed25519" }, false, ["sign"]);
  let sig = hex(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(ts + text)));
  if (o.badSignature) sig = sig.replace(/^./, (c) => (c === "0" ? "1" : "0"));
  return SELF.fetch(`${BOT}/interactions`, { method: "POST", body: text, headers: { "x-signature-ed25519": sig, "x-signature-timestamp": ts } });
}

/**
 * Sign in as `u` through the real routes: /auth/login's state cookie, Discord's redirect back with `code`,
 * and /auth/callback. Answers the session cookie (`name=value`).
 */
export async function signIn(code: string, u: OAuthUser): Promise<string> {
  const { SELF } = await import("cloudflare:test");
  state.oauth.set(code, u);
  const login = await SELF.fetch(`${BOT}/auth/login`, { redirect: "manual" });
  const stateParam = new URL(login.headers.get("location")!).searchParams.get("state")!;
  const stateCookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const cb = await SELF.fetch(`${BOT}/auth/callback?code=${code}&state=${stateParam}`, { redirect: "manual", headers: { cookie: stateCookie } });
  const session = cb.headers.getSetCookie().find((c) => c.startsWith("__Host-session="));
  if (!session) throw new Error(`no session: ${cb.status} ${cb.headers.get("location")}`);
  return session.split(";")[0]!;
}

export const member = (id: string, username: string, permissions = "0") => ({ user: { id, username }, permissions });

/** `/agent <sub> …` in `guild`, from `who`. */
export function command(guild: string, channelId: string, who: ReturnType<typeof member>, sub: string, options: Record<string, string> = {}) {
  return interact({
    type: 2, id: next("i"), token: next("itok"), application_id: APP_ID, guild_id: guild, channel_id: channelId, member: who,
    data: { name: "agent", options: [{ type: 1, name: sub, options: Object.entries(options).map(([name, value]) => ({ name, type: 3, value })) }] },
  });
}

/** One of nest's events, POSTed to /hooks/nest signed as nest signs it. */
export async function nestEvent(event: Record<string, unknown>): Promise<Response> {
  const { SELF } = await import("cloudflare:test");
  const body = JSON.stringify(event);
  const t = Date.now();
  return SELF.fetch(`${BOT}/hooks/nest`, { method: "POST", body, headers: { "nest-signature": `t=${t},v1=${await signWebhook(env.NEST_WEBHOOK_SECRET!, t, body)}` } });
}

/** A Nest-Identity token for the bot's MCP server (`/mcp` unless `aud` says another of its servers). */
export async function identity(claims: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const h = b64urlJson({ alg: "EdDSA", kid: "k1", typ: "JWT" });
  const p = b64urlJson({ iss: NEST, aud: `${BOT}/mcp`, iat: now, exp: now + 300, owner: CLIENT, client: CLIENT, ...claims });
  const key = await crypto.subtle.importKey("jwk", JSON.parse(env.TEST_NEST_PRIVATE_KEY), { name: "Ed25519" }, false, ["sign"]);
  return `${h}.${p}.${b64url(new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(`${h}.${p}`))))}`;
}

export async function mcp(token: string, method: string, params: Record<string, unknown> = {}, path = "/mcp"): Promise<Response> {
  const { SELF } = await import("cloudflare:test");
  return SELF.fetch(`${BOT}${path}`, { method: "POST", headers: { "nest-identity": token, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
}
