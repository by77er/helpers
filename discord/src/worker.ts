// The nest-discord Worker. Its routes:
// - POST /interactions: Discord's slash commands and buttons (Ed25519-signed by Discord);
// - POST /hooks/nest: nest's events about the app's agents (HMAC-signed by nest);
// - POST /mcp: the agents' Discord tools (Nest-Identity);
// - /admin/*: setup and the gateway's switch (ADMIN_TOKEN).
// The one Gateway connection lives in GatewayDO; each guild's agents in its GuildDO. A cron kicks the
// gateway's watchdog in case its alarm chain ever broke.

import { catalogFor } from "./catalog";
import { COMMANDS } from "./commands";
import { discordFrom } from "./discord";
import { directory, type Env, gateway, guild } from "./env";
import { APP_LABEL } from "./identity";
import { handleInteractions } from "./interactions";
import { handleMcp } from "./mcp";
import { clientIdOf, NestError, nestFrom } from "./nest";
import { routable, verifySignature } from "./nest-webhook";

export { DirectoryDO } from "./directory";
export { GatewayDO } from "./gateway";
export { GuildDO } from "./guild";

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
      const status = await gateway(env).start();
      return json({ catalog: { capabilities: Object.keys(catalog.capabilities), templates: Object.keys(catalog.templates) }, commands: COMMANDS.map((c) => c.name), gateway: status });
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
    default:
      return new Response(null, { status: 404 });
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    try {
      if (path === "/interactions") return await handleInteractions(request, env);
      if (path === "/hooks/nest") return await nestHook(request, env);
      if (path === "/mcp") return await handleMcp(request, env);
      if (path.startsWith("/admin/")) return await admin(request, env, path);
    } catch (e) {
      console.error("request failed", path, String(e));
      return new Response(null, { status: 500 });
    }
    if (path === "/") return new Response("nest-discord\n");
    return new Response(null, { status: 404 });
  },
  async scheduled(_controller, env) {
    await gateway(env).ensure();
  },
} satisfies ExportedHandler<Env>;
