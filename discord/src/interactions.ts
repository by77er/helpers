// POST /interactions: Discord's HTTP interactions (slash commands, autocomplete, the ask buttons), each
// signed with the application's Ed25519 key. Anything slow (a spawn) is the guild's outbox job: the
// command answers at once, deferred, and the job edits that answer when it's done.
// https://discord.com/developers/docs/interactions/receiving-and-responding

import { PREBUILT } from "./catalog";
import { verifyInteraction } from "./discord";
import { type Env, guild } from "./env";

const T = { PING: 1, COMMAND: 2, COMPONENT: 3, AUTOCOMPLETE: 4 } as const;
const R = { PONG: 1, MESSAGE: 4, DEFERRED: 5, UPDATE: 7, AUTOCOMPLETE: 8 } as const;
const EPHEMERAL = 1 << 6;

interface Option {
  name: string;
  type: number;
  value?: string | number | boolean;
  focused?: boolean;
  options?: Option[];
}

export interface Interaction {
  type: number;
  id: string;
  token: string;
  application_id: string;
  guild_id?: string;
  channel_id?: string;
  member?: { user: { id: string; username: string }; permissions: string };
  user?: { id: string; username: string };
  data?: { name?: string; options?: Option[]; custom_id?: string };
  message?: { content?: string };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const reply = (content: string, ephemeral = true) => json({ type: R.MESSAGE, data: { content, allowed_mentions: { parse: [] }, ...(ephemeral ? { flags: EPHEMERAL } : {}) } });

export async function handleInteractions(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (!env.DISCORD_PUBLIC_KEY) return new Response(null, { status: 503 });
  const body = await request.text();
  const ok = await verifyInteraction(env.DISCORD_PUBLIC_KEY, request.headers.get("x-signature-ed25519"), request.headers.get("x-signature-timestamp"), body);
  if (!ok) return new Response("bad signature", { status: 401 });
  let i: Interaction;
  try {
    i = JSON.parse(body) as Interaction;
  } catch {
    return new Response(null, { status: 400 });
  }
  return interaction(i, env);
}

export async function interaction(i: Interaction, env: Env): Promise<Response> {
  if (i.type === T.PING) return json({ type: R.PONG });
  if (!i.guild_id || !i.member) return reply("Agents live in servers: use this in one.");
  const g = guild(env, i.guild_id);
  const user = i.member.user;

  if (i.type === T.AUTOCOMPLETE) {
    const focused = i.data?.options?.[0]?.options?.find((o) => o.focused);
    const names = await g.names(i.guild_id, typeof focused?.value === "string" ? focused.value : "");
    return json({ type: R.AUTOCOMPLETE, data: { choices: names.map((n) => ({ name: n, value: n })) } });
  }

  if (i.type === T.COMPONENT) {
    const m = /^ask:([yn]):(agt_[A-Za-z0-9]+):(.+)$/.exec(i.data?.custom_id ?? "");
    if (!m) return reply("That button isn't one of mine any more.");
    const approve = m[1] === "y";
    const r = await g.answerAsk(i.guild_id, m[2]!, m[3]!, approve, { id: user.id, permissions: i.member.permissions });
    if ("error" in r) return reply(r.error);
    const verdict = approve ? `✅ Approved by <@${user.id}>` : `🚫 Denied by <@${user.id}>`;
    return json({ type: R.UPDATE, data: { content: `${(i.message?.content ?? "").slice(0, 1800)}\n${verdict}`, components: [], allowed_mentions: { parse: [] } } });
  }

  if (i.type !== T.COMMAND || i.data?.name !== "agent") return reply("I don't know that command.");
  const sub = i.data.options?.[0];
  const opt = (name: string) => {
    const v = sub?.options?.find((o) => o.name === name)?.value;
    return typeof v === "string" ? v.trim() : null;
  };
  switch (sub?.name) {
    case "spawn": {
      const r = await g.spawn(i.guild_id, {
        template: opt("template") ?? "",
        name: opt("name") ?? "",
        avatar_url: opt("avatar") || null,
        instructions: opt("instructions") || null,
        user: { id: user.id, username: user.username },
        channel_id: i.channel_id ?? "",
        interaction: { app: i.application_id, token: i.token },
      });
      if ("error" in r) return reply(`Can't spawn that: ${r.error}.`);
      // Public, so the channel sees the agent arrive; the spawn job edits it.
      return json({ type: R.DEFERRED });
    }
    case "list": {
      const rows = await g.list(i.guild_id);
      const lines = rows.map((a) => {
        const title = PREBUILT[a.template]?.title ?? a.template;
        const ping = a.role_id ? `<@&${a.role_id}>` : `**${a.name}** (role deleted: reply to its messages instead)`;
        const state = a.state === "live" ? "" : ` · ${a.state}`;
        return `• ${ping} · ${title}${state} · spawned by <@${a.created_by}> <t:${Math.floor(a.created_ms / 1000)}:R>`;
      });
      const templates = Object.entries(PREBUILT).map(([k, p]) => `\`${k}\` ${p.description}`).join("\n");
      return reply(`${lines.length ? lines.join("\n") : "No agents here yet."}\n\n**Templates**\n${templates}`);
    }
    case "end": {
      const r = await g.end(i.guild_id, opt("name") ?? "", user.username, { app: i.application_id, token: i.token });
      return "error" in r ? reply(`Can't: ${r.error}.`) : reply(r.ok, false);
    }
    case "interrupt": {
      const r = await g.interrupt(i.guild_id, opt("name") ?? "");
      return "error" in r ? reply(`Can't: ${r.error}.`) : reply(r.ok);
    }
    default:
      return reply("I don't know that command.");
  }
}
