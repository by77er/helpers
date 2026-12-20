// The dashboard's JSON API under /api/, for a signed-in Discord user (src/auth.ts). A user sees the
// servers they own or have Manage Server (or Administrator) in, and configures agents only in those the bot
// is in: the same people `/agent` is open to by default. Writes must come from the dashboard's own origin
// (the session cookie is SameSite=Lax; this closes the rest of CSRF).

import { agentAvatarSeed, avatarUrl } from "./avatar";
import { canManage, type Viewer, viewer } from "./auth";
import { PREBUILT, prebuiltSpec } from "./catalog";
import { discordFrom, everyoneCanView } from "./discord";
import { directory, type Env, guild } from "./env";
import type { UserGuild } from "./sessions";

/**
 * Administrator: agents with the server tools manage channels, roles, members and events, so the bot asks for
 * everything. Which changes wait for a person's approval is the bot's own business (GuildDO.requestAction).
 */
export const BOT_PERMISSIONS = "8";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const problem = (status: number, error: string) => json({ error }, status);

const icon = (g: { id: string; icon: string | null }) => (g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=96` : null);
const avatar = (v: Viewer) => (v.avatar ? `https://cdn.discordapp.com/avatars/${v.id}/${v.avatar}.png?size=96` : null);

export const inviteUrl = (env: Env, guildId?: string) => {
  const u = new URL("https://discord.com/oauth2/authorize");
  u.search = new URLSearchParams({
    client_id: env.DISCORD_APPLICATION_ID, scope: "bot applications.commands", permissions: BOT_PERMISSIONS,
    ...(guildId ? { guild_id: guildId, disable_guild_select: "true" } : {}),
  }).toString();
  return u.toString();
};

async function body(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = await request.json();
    return typeof b === "object" && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : undefined);

export async function handleApi(request: Request, env: Env, path: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (request.headers.get("origin") !== new URL(env.PUBLIC_BASE_URL).origin) return problem(403, "cross-origin write");
  }
  const v = await viewer(request, env);
  if (!v) return problem(401, "sign in with Discord");
  const manageable = v.guilds.filter(canManage);

  if (path === "/api/me" && request.method === "GET") {
    const bot = new Set(await directory(env).botGuilds());
    return json({
      user: { id: v.id, username: v.username, global_name: v.global_name, avatar_url: avatar(v) },
      guilds: manageable
        .map((g) => ({ id: g.id, name: g.name, icon_url: icon(g), bot: bot.has(g.id), invite_url: inviteUrl(env, g.id) }))
        .sort((a, b) => Number(b.bot) - Number(a.bot) || a.name.localeCompare(b.name)),
    });
  }

  const conn = /^\/api\/guilds\/(\d{1,25})\/connections(?:\/(c[a-z0-9]{1,16})(\/authorize)?)?$/.exec(path);
  const tpl = /^\/api\/guilds\/(\d{1,25})\/templates(?:\/([a-z][a-z0-9-]{1,19}))?$/.exec(path);
  const prob = /^\/api\/guilds\/(\d{1,25})\/problems\/(\d{1,15})$/.exec(path);
  const agents = /^\/api\/guilds\/(\d{1,25})(\/agents(?:\/([^/]+)(?:\/(interrupt|respawn|update))?)?)?$/.exec(path);
  const guildId = conn?.[1] ?? tpl?.[1] ?? prob?.[1] ?? agents?.[1];
  if (!guildId) return problem(404, "no such route");
  const g = manageable.find((x) => x.id === guildId);
  // Not one of theirs and not one they manage: the same answer, so ids reveal nothing.
  if (!g) return problem(404, "no such server");
  if (!(await directory(env).botGuilds()).includes(g.id)) return problem(409, "the bot isn't in this server yet");
  const stub = guild(env, g.id);
  const by = { id: v.id, username: v.username };

  if (conn) return connections(request, stub, g.id, conn[2] ?? null, !!conn[3], by);
  if (tpl) return templates(request, stub, g.id, tpl[2] ?? null, by);
  if (prob) {
    if (request.method !== "DELETE") return problem(405, "not allowed");
    const r = await stub.dismissProblem(g.id, Number(prob[2]));
    return "error" in r ? problem(404, r.error) : json(r);
  }
  const m = agents!;
  const name = m[3] ? decodeURIComponent(m[3]) : null;

  if (!m[2] && request.method === "GET") return json(await overview(env, g));

  if (m[2] && !name && request.method === "POST") {
    const b = await body(request);
    if (!b) return problem(400, "a JSON object, please");
    const channels = await textChannels(env, g.id);
    const channel = str(b.channel_id);
    if (!channel || !channels.some((c) => c.id === channel)) return problem(400, "pick a channel for it to introduce itself in");
    const r = await stub.spawn(g.id, {
      template: str(b.template) ?? "", name: str(b.name) ?? "", avatar_url: str(b.avatar_url) || null, instructions: str(b.instructions) || null,
      user: by, channel_id: channel, interaction: null,
    });
    return "error" in r ? problem(400, r.error) : json({ ok: true }, 202);
  }

  if (name && !m[4] && request.method === "PATCH") {
    const b = await body(request);
    if (!b) return problem(400, "a JSON object, please");
    const patch: { avatar_url?: string | null; instructions?: string | null; home_channel?: string | null } = {};
    if ("avatar_url" in b) patch.avatar_url = str(b.avatar_url) || null;
    if ("home_channel" in b) patch.home_channel = str(b.home_channel) || null;
    if ("instructions" in b) patch.instructions = str(b.instructions) || null;
    const r = await stub.edit(g.id, name, patch, by);
    return "error" in r ? problem(400, r.error) : json({ ok: true });
  }

  if (name && !m[4] && request.method === "DELETE") {
    const r = await stub.end(g.id, name, v.username, null);
    return "error" in r ? problem(400, r.error) : json({ ok: true }, 202);
  }

  if (name && m[4] && request.method === "POST") {
    const r = m[4] === "interrupt" ? await stub.interrupt(g.id, name) : m[4] === "respawn" ? await stub.respawn(g.id, name, by) : await stub.updateInstructions(g.id, name, by);
    return "error" in r ? problem(400, r.error) : json({ ok: true }, m[4] === "respawn" ? 202 : 200);
  }

  return problem(405, "not allowed");
}

/** The channels an agent can be introduced in: text and announcement channels everyone can see. */
async function textChannels(env: Env, guildId: string): Promise<{ id: string; name: string }[]> {
  const d = discordFrom(env);
  if (!d) return [];
  const [channels, roles] = await Promise.all([d.guildChannels(guildId), d.guildRoles(guildId)]);
  const everyone = BigInt(roles.find((r) => r.id === guildId)?.permissions ?? "0");
  return channels
    .filter((c) => (c.type === 0 || c.type === 5) && everyoneCanView(guildId, everyone, c))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((c) => ({ id: c.id, name: c.name ?? c.id }));
}

/** A server's own templates (`/api/guilds/<id>/templates[/<template>]`): make one, save a new version of one, delete one. */
async function templates(request: Request, stub: ReturnType<typeof guild>, guildId: string, id: string | null, by: { id: string; username: string }): Promise<Response> {
  if ((request.method === "POST" && !id) || (request.method === "PUT" && id)) {
    const b = await body(request);
    if (!b) return problem(400, "a JSON object, please");
    const r = await stub.saveTemplate(guildId, id, b, typeof b.base_version === "number" ? b.base_version : null, by);
    return "error" in r ? problem(r.conflict ? 409 : 400, r.error) : json(r, id ? 200 : 201);
  }
  if (request.method === "DELETE" && id) {
    const r = await stub.deleteTemplate(guildId, id);
    return "error" in r ? problem(404, r.error) : json(r);
  }
  return problem(405, "not allowed");
}

/**
 * A server's connections to external services (`/api/guilds/<id>/connections[/<entry>[/authorize]]`): add one
 * (an MCP server's URL, signed in with OAuth or an API key), sign one in again, take one out.
 */
async function connections(request: Request, stub: ReturnType<typeof guild>, guildId: string, entry: string | null, authorize: boolean, by: { id: string; username: string }): Promise<Response> {
  if (!entry && request.method === "POST") {
    const b = await body(request);
    if (!b) return problem(400, "a JSON object, please");
    const kind = b.kind === "key" ? "key" : b.kind === "oauth" ? "oauth" : b.kind === "identity" ? "identity" : null;
    if (!kind) return problem(400, "kind is oauth, key or identity");
    const r = await stub.addConnection(guildId, {
      name: str(b.name) ?? "", url: str(b.url) ?? "", kind, key: typeof b.key === "string" ? b.key.trim() : null, mode: b.mode === "allow" ? "allow" : "approve",
      client_id: typeof b.client_id === "string" ? b.client_id : null, client_secret: typeof b.client_secret === "string" ? b.client_secret : null,
      // Scopes as a list, or one string split on spaces and commas (as a person pastes them).
      authorize_params: b.authorize_params && typeof b.authorize_params === "object" && !Array.isArray(b.authorize_params) ? (b.authorize_params as Record<string, string>) : null,
      scopes: Array.isArray(b.scopes) ? b.scopes.filter((s): s is string => typeof s === "string") : typeof b.scopes === "string" ? b.scopes.split(/[\s,]+/).filter(Boolean) : null,
    }, by);
    if (!("entry" in r)) return problem(400, r.error);
    return json(r, 201);
  }
  if (entry && authorize && request.method === "POST") {
    const r = await stub.authorizeConnection(guildId, entry);
    return "error" in r ? problem(400, r.error) : json(r);
  }
  if (entry && !authorize && request.method === "PATCH") {
    const b = await body(request);
    if (!b || (b.mode !== "approve" && b.mode !== "allow")) return problem(400, "mode is approve or allow");
    const r = await stub.setConnectionMode(guildId, entry, b.mode);
    return "error" in r ? problem(400, r.error) : json(r);
  }
  if (entry && !authorize && request.method === "DELETE") {
    const r = await stub.removeConnection(guildId, entry);
    return "error" in r ? problem(502, r.error) : json(r);
  }
  return problem(405, "not allowed");
}

async function overview(env: Env, g: UserGuild) {
  const stub = guild(env, g.id);
  const [agents, channels, connections, own, problems] = await Promise.all([
    stub.overview(g.id), textChannels(env, g.id), stub.connections(g.id), stub.templates(g.id), stub.problems(g.id),
  ]);
  return {
    guild: { id: g.id, name: g.name, icon_url: icon(g) },
    agents: agents.map((a) => ({
      name: a.name, template: a.template, state: a.state, nest_state: a.nest_state, hands: a.hands, role_id: a.role_id, avatar_url: a.avatar_url,
      // What the agent posts with: its own, or the one generated from its server and name.
      avatar: a.avatar_url ?? avatarUrl(env.PUBLIC_BASE_URL, agentAvatarSeed(g.id, a.name)),
      instructions: a.instructions, created_by: a.created_by_name, spawned_by: a.spawned_by ?? null, created_ms: a.created_ms, channel_id: a.reply_channel, home_channel: a.home_channel ?? null, connections: a.connections,
      template_title: a.template_title, template_version: a.template_version, template_latest: a.template_latest, template_change: a.template_change, template_gone: a.template_gone, app_behind: a.app_behind,
    })),
    connections,
    // The prebuilt templates (read-only starting points), then the server's own at their latest versions.
    templates: [
      ...Object.entries(PREBUILT).map(([id, p]) => ({ id, kind: "prebuilt", title: p.title, description: p.description, hands: p.hands, version: null, spec: prebuiltSpec(id) })),
      ...own.map((t) => ({
        id: t.id, kind: "server", title: t.spec.title, description: t.spec.description, hands: t.spec.sandbox, version: t.version, spec: t.spec,
        updated_by: t.updated_by, updated_ms: t.updated_ms, agents: t.agents, behind: t.behind,
      })),
    ],
    channels,
    problems,
    // The Telegram pins connection's URL (this app's own /mcp/telegram, as the identity's `aud` names it), when the
    // operator set up a Telegram bot.
    telegram_url: env.TELEGRAM_BOT_TOKEN ? `${env.PUBLIC_BASE_URL}/mcp/telegram` : null,
  };
}
