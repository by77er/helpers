// The nest-discord Worker. Its routes:
// - POST /interactions: Discord's slash commands and buttons (Ed25519-signed by Discord);
// - POST /hooks/nest: nest's events about the app's agents (HMAC-signed by nest);
// - POST /mcp, /mcp/server, /mcp/agents: the agents' tools, one capability each (Nest-Identity);
// - /admin/*: setup and the gateway's switch (ADMIN_TOKEN);
// - GET /avatars/v1/<seed>.png: a generated avatar, the default for agents without one (src/avatar.ts);
// - /auth/* and /api/*: the dashboard's Discord sign-in and its JSON API (src/auth.ts, src/api.ts);
// - everything else: the dashboard's page (Vite's build, src/ui/), with a strict CSP.
// The one Gateway connection lives in GatewayDO; each guild's agents in its GuildDO. A cron kicks the
// gateway's watchdog in case its alarm chain ever broke.

import { handleApi } from "./api";
import { audit } from "./audit";
import { handleAvatar } from "./avatar";
import { callback, login, logout } from "./auth";
import { catalogFor } from "./catalog";
import { COMMANDS } from "./commands";
import { discordFrom } from "./discord";
import { directory, type Env, gateway, guild } from "./env";
import { APP_LABEL } from "./identity";
import { handleInteractions } from "./interactions";
import { handleMcp, isMcpPath } from "./mcp";
import { clientIdOf, NestError, nestFrom } from "./nest";
import { routable, verifySignature } from "./nest-webhook";

export { DirectoryDO } from "./directory";
export { GatewayDO } from "./gateway";
export { GuildDO } from "./guild";
export { SessionDO } from "./sessions";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body, null, 2), { status, headers: { "content-type": "application/json" } });

/** Equal strings, compared in time that doesn't depend on where they differ. */
function constantTimeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i]! ^ y[i]!;
  return d === 0;
}

/**
 * `POST /hooks/nest`: one event. Routed by its agent to its guild; an agent the directory doesn't know is
 * looked up by its labels once, trusted only for an agent the app created itself. A failure answers 5xx, so
 * nest delivers it again; the guild dedups by event id.
 */
async function nestHook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (!env.NEST_WEBHOOK_SECRET) return new Response(null, { status: 503 });
  const body = await request.text();
  if (!(await verifySignature(env.NEST_WEBHOOK_SECRET, request.headers.get("nest-signature"), body))) return new Response(null, { status: 401 });
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return new Response(null, { status: 400 });
  }
  const event = routable(raw);
  if (!event) return json({ ignored: true });
  const dir = directory(env);
  let g = await dir.lookup(event.agent);
  if (g === undefined) {
    const nest = nestFrom(env);
    const me = clientIdOf(env.NEST_CLIENT_TOKEN);
    if (!nest || !me) return new Response(null, { status: 503 });
    try {
      const a = await nest.getAgent(event.agent);
      const l = a.labels ?? {};
      g = a.owner === me && a.client === me && l.app === APP_LABEL && typeof l.guild === "string" ? l.guild : null;
    } catch (e) {
      if (!(e instanceof NestError && e.status === 404)) return new Response(null, { status: 502 });
      g = null;
    }
    await dir.record(event.agent, g);
  }
  if (g) await guild(env, g).onNestEvent(g, event);
  return json({ ok: true });
}

async function admin(request: Request, env: Env, path: string): Promise<Response> {
  const auth = request.headers.get("authorization") ?? "";
  if (!env.ADMIN_TOKEN || !constantTimeEqual(auth, `Bearer ${env.ADMIN_TOKEN}`)) return new Response(null, { status: 401 });
  const nest = nestFrom(env);
  const discord = discordFrom(env);
  switch (`${request.method} ${path}`) {
    case "GET /admin/status":
      return json({ gateway: await gateway(env).status() });
    case "POST /admin/setup": {
      // Idempotent: the catalog and the commands are written whole, and the gateway turned on.
      if (!nest || !discord) return json({ error: "NEST_CLIENT_TOKEN and DISCORD_BOT_TOKEN must be set" }, 503);
      const catalog = catalogFor(env.PUBLIC_BASE_URL);
      // Capabilities first: the templates name them.
      for (const [name, body] of Object.entries(catalog.capabilities)) await nest.putCatalog("capabilities", name, body);
      for (const [name, body] of Object.entries(catalog.templates)) await nest.putCatalog("templates", name, body);
      await discord.putCommands(env.DISCORD_APPLICATION_ID, COMMANDS);
      // Discord sends its interactions here from now on (it checks the URL with a signed ping first). A refusal
      // doesn't fail the setup: the answer says why, and the developer portal can set it by hand.
      const endpoint = `${env.PUBLIC_BASE_URL}/interactions`;
      let interactions: { endpoint: string; set: boolean; error?: string };
      try {
        await discord.setInteractionsEndpoint(endpoint);
        interactions = { endpoint, set: true };
      } catch (e) {
        interactions = { endpoint, set: false, error: String(e instanceof Error ? e.message : e).slice(0, 300) };
      }
      const status = await gateway(env).start();
      return json({
        catalog: { capabilities: Object.keys(catalog.capabilities), templates: Object.keys(catalog.templates) }, commands: COMMANDS.map((c) => c.name), interactions, gateway: status,
      });
    }
    case "POST /admin/nest-webhook": {
      // nest shows the signing secret once: put it with `wrangler secret put NEST_WEBHOOK_SECRET`.
      if (!nest) return json({ error: "NEST_CLIENT_TOKEN must be set" }, 503);
      const r = await nest.setWebhook(`${env.PUBLIC_BASE_URL}/hooks/nest`);
      return json({ ...r, next: "wrangler secret put NEST_WEBHOOK_SECRET with the secret above" });
    }
    case "POST /admin/gateway/start":
      return json({ gateway: await gateway(env).start() });
    case "POST /admin/gateway/stop":
      return json({ gateway: await gateway(env).stop() });
    case "POST /admin/respawn": {
      // Every live agent an app update or a newer template version left behind, in every server, respawned (each
      // starts a fresh conversation and is told why). `?dry_run=1` only lists them.
      if (!nest) return json({ error: "NEST_CLIENT_TOKEN must be set" }, 503);
      const dry = new URL(request.url).searchParams.get("dry_run") === "1";
      const guilds = await directory(env).botGuilds();
      const out: Record<string, unknown> = {};
      for (const g of guilds) {
        const r = await guild(env, g).respawnBehind(g, dry);
        if (r.length) out[g] = r;
      }
      return json({ dry_run: dry, guilds: guilds.length, respawned: out });
    }
    case "GET /admin/audit":
      // Read-only: what nest holds for the app that no server's rows know, and the other way round (src/audit.ts).
      if (!nest) return json({ error: "NEST_CLIENT_TOKEN must be set" }, 503);
      return json(await audit(env, nest));
    default:
      return new Response(null, { status: 404 });
  }
}

/**
 * The page's headers: everything from this origin, but images from anywhere https (an agent's avatar is any
 * https URL its spawner gives), and never framed. The built page has no inline script or style.
 */
export function withSecurityHeaders(res: Response): Response {
  // `vite dev` injects inline scripts and styles (hot reload); `vite build` makes this branch `false`.
  if (import.meta.env.DEV) return res;
  const out = new Response(res.body, res);
  out.headers.set(
    "content-security-policy",
    "default-src 'self'; img-src 'self' https: data:; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  out.headers.set("x-content-type-options", "nosniff");
  out.headers.set("referrer-policy", "same-origin");
  return out;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    try {
      if (path === "/interactions") return await handleInteractions(request, env);
      if (path === "/hooks/nest") return await nestHook(request, env);
      if (isMcpPath(path)) return await handleMcp(request, env, path);
      if (path.startsWith("/admin/")) return await admin(request, env, path);
      if (path.startsWith("/avatars/")) return await handleAvatar(request, path);
      if (path === "/auth/login" && request.method === "GET") return await login(env);
      if (path === "/auth/callback" && request.method === "GET") return await callback(request, env);
      if (path === "/auth/logout" && request.method === "POST") {
        if (request.headers.get("origin") !== new URL(env.PUBLIC_BASE_URL).origin) return new Response(null, { status: 403 });
        return await logout(request, env);
      }
      if (path.startsWith("/api/")) return await handleApi(request, env, path);
      if (path.startsWith("/auth/") || path.startsWith("/hooks/")) return new Response(null, { status: 404 });
    } catch (e) {
      console.error("request failed", path, String(e));
      return new Response(JSON.stringify({ error: "something went wrong" }), { status: 500, headers: { "content-type": "application/json" } });
    }
    // No page without a build (`wrangler dev` on its own, the tests): `vite dev` or `vite build` makes one.
    if (!env.ASSETS) return withSecurityHeaders(new Response("the dashboard isn't built: run vite build\n", { status: 404 }));
    return withSecurityHeaders(await env.ASSETS.fetch(request));
  },
  async scheduled(_controller, env) {
    await gateway(env).watchdog();
  },
} satisfies ExportedHandler<Env>;
