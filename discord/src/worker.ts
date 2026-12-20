// The nest-discord Worker. Its routes:
// - POST /interactions: Discord's slash commands and buttons (Ed25519-signed by Discord);
// - POST /hooks/nest: nest's events about the app's agents (HMAC-signed by nest);
// - POST /hooks/telegram: the Telegram bot's updates (with setWebhook's secret), when it has one (src/telegram.ts);
// - POST /mcp, /mcp/server, /mcp/agents: the agents' tools, one capability each (Nest-Identity); /mcp/telegram,
//   Telegram groups' pins, for the servers whose admins connect it;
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
import { MAX_TELEGRAM_GROUPS } from "./directory";
import { botUsername, faceOf, interpret, isAdmin, pinOf, type TgUpdate, telegramFrom, webhookSecret } from "./telegram";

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

/**
 * `POST /hooks/telegram`: one update from the Telegram bot. Pins in a linked group go to its server; `/link@<bot> <code>`
 * links a group; the bot leaving a group unlinks it. A failure answers 5xx, so Telegram sends the update again: each
 * step is safe to repeat.
 */
async function telegramHook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  const tg = telegramFrom(env);
  if (!tg) return new Response(null, { status: 404 });
  if (!constantTimeEqual(request.headers.get("x-telegram-bot-api-secret-token") ?? "", await webhookSecret(env.TELEGRAM_BOT_TOKEN!))) return new Response(null, { status: 401 });
  let update: TgUpdate;
  try {
    update = (await request.json()) as TgUpdate;
  } catch {
    return json({ ignored: true });
  }
  if (typeof update !== "object" || update === null) return json({ ignored: true });
  const ev = interpret(update, await botUsername(env));
  if (!ev) return json({ ignored: true });
  const dir = directory(env);
  // A reply is a courtesy: one Telegram refuses doesn't undo what was done, or make Telegram send the update again.
  const say = (chat: string, text: string, replyTo?: number) => tg.sendMessage(chat, text, replyTo).catch(() => undefined);
  const bot = await botUsername(env);
  switch (ev.kind) {
    case "pin": {
      const to = await dir.telegramRoute(ev.chat.id);
      if (to) await guild(env, to.guild).telegramPin(to.guild, { ...ev.chat, id: to.chat }, ev.pin, true, ev.chat.id);
      break;
    }
    case "title": {
      const g = await dir.telegramGuild(ev.chat.id);
      if (g) await guild(env, g).telegramTitle(g, ev.chat);
      break;
    }
    case "link": {
      // Moving a group linked to another server is a group admin's call; a first link is anyone's who could add the bot,
      // and the bot says so in the group.
      let mayMove = ev.anonymous_admin;
      if (!mayMove && ev.from_id !== null && (await dir.telegramGuild(ev.chat.id)) !== null) {
        mayMove = isAdmin((await tg.getChatMember(ev.chat.id, ev.from_id).catch(() => ({ status: "" }))).status);
      }
      const r = await dir.redeemTelegram(ev.code, ev.chat.id, mayMove);
      if ("error" in r) {
        const why = {
          unknown: "That code isn't one I know, has expired, or was used in another group. Ask an agent on your Discord server for a new one.",
          move: "This group is linked to another Discord server already. Only a group admin can move it.",
          full: `That Discord server has ${MAX_TELEGRAM_GROUPS} Telegram groups linked already, the most it can.`,
        }[r.error];
        await say(ev.chat.id, why, ev.message_id);
        break;
      }
      // The server it was linked to before drops it on its next read (its reads show only what the directory links).
      const g = guild(env, r.guild);
      await g.telegramLinked(r.guild, ev.chat, ev.by);
      // What's pinned now, so the server sees it without waiting for the next pin.
      const now = await tg.getChat(ev.chat.id).catch(() => null);
      if (now?.pinned_message) await g.telegramPin(r.guild, { ...faceOf(now), id: ev.chat.id }, pinOf(now.pinned_message, null), false);
      await say(ev.chat.id, "Linked. From now on, what's pinned in this group is shared with the agents of a Discord server. To stop, remove me from the group.", ev.message_id);
      break;
    }
    case "link_here":
      await say(ev.chat_id, `To link this group, ask an agent on your Discord server for a code, then send /link@${bot} <code> here.`, ev.message_id);
      break;
    case "added":
      await dir.telegramAdded(ev.chat_id);
      if (!(await dir.telegramGuild(ev.chat_id))) {
        await say(ev.chat_id, `Hi. I share what's pinned in a group with the agents of a Discord server once the group is linked. To link it: ask an agent there for a code, then send /link@${bot} <code> here.`);
      }
      break;
    case "gone":
      // The server drops the group on its next read, unless it turns out to have become a supergroup.
      await dir.telegramGone(ev.chat_id, undefined, ev.at_ms);
      break;
    case "migrated": {
      const m = await dir.telegramMigrated(ev.from, ev.to);
      if (m) await guild(env, m.guild).telegramMigrated(m.guild, ev.from, ev.to, m.carried);
      break;
    }
    case "start":
      await say(ev.chat_id, `I share what's pinned in Telegram groups with the agents of a Discord server. Ask an agent there for a link code, add me to the group, and send /link@${bot} <code> in it. I read only pins and commands sent to me.`);
      break;
  }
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
      // The Telegram bot's updates come here, with a secret derived from its token (set again each setup: a new token
      // makes a new secret).
      const tg = telegramFrom(env);
      let telegram: { webhook: string; set: boolean; bot?: string; error?: string } | null = null;
      if (tg) {
        const webhook = `${env.PUBLIC_BASE_URL}/hooks/telegram`;
        try {
          await tg.setWebhook(webhook, await webhookSecret(env.TELEGRAM_BOT_TOKEN!));
          telegram = { webhook, set: true, bot: `@${await botUsername(env)}` };
        } catch (e) {
          telegram = { webhook, set: false, error: String(e instanceof Error ? e.message : e).slice(0, 300) };
        }
      }
      return json({
        catalog: { capabilities: Object.keys(catalog.capabilities), templates: Object.keys(catalog.templates) }, commands: COMMANDS.map((c) => c.name), interactions, gateway: status,
        ...(telegram ? { telegram } : {}),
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
      if (path === "/hooks/telegram") return await telegramHook(request, env);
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
