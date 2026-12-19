// POST /interactions: Discord's HTTP interactions (slash commands, autocomplete, the ask and proposal buttons), each
// signed with the application's Ed25519 key. Anything slow (a spawn) is the guild's outbox job: the
// command answers at once, deferred, and the job edits that answer when it's done.
// https://discord.com/developers/docs/interactions/receiving-and-responding

import { buttonFace, verifyInteraction } from "./discord";
import { type Env, guild } from "./env";

const T = { PING: 1, COMMAND: 2, COMPONENT: 3, AUTOCOMPLETE: 4 } as const;
const R = { PONG: 1, MESSAGE: 4, DEFERRED: 5, DEFERRED_UPDATE: 6, AUTOCOMPLETE: 8 } as const;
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
  member?: { user: { id: string; username: string }; permissions: string; roles?: string[] };
  user?: { id: string; username: string };
  data?: { name?: string; options?: Option[]; custom_id?: string };
  message?: { id?: string; edited_timestamp?: string | null; content?: string; embeds?: unknown[]; attachments?: unknown[]; components?: unknown[]; poll?: unknown };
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
    const typed = typeof focused?.value === "string" ? focused.value : "";
    if (focused?.name === "template") return json({ type: R.AUTOCOMPLETE, data: { choices: await g.templateChoices(i.guild_id, typed) } });
    const names = await g.names(i.guild_id, typed);
    return json({ type: R.AUTOCOMPLETE, data: { choices: names.map((n) => ({ name: n, value: n })) } });
  }

  if (i.type === T.COMPONENT) {
    // The clicked message as people saw it: its text, or something that can't match a stored post if anything else
    // (an embed, a file) was added to it, so an edited approval post can't be approved.
    const extra = (i.message?.embeds?.length ?? 0) + (i.message?.attachments?.length ?? 0) + (i.message?.poll ? 1 : 0);
    // An edited one too: the bot never edits a post before it's answered, so it was edited back, maybe after it was read.
    const edited = i.message?.edited_timestamp ? "\n[edited]" : "";
    const shown = `${i.message?.content ?? ""}${extra ? `\n[and ${extra} embed(s), file(s) or poll]` : ""}${edited}`;
    const buttons = buttonFace(i.message?.components);
    // An agent's proposed template: the template is made from the guild's outbox, which then edits the message.
    const t = /^tpl:([yn]):(p[0-9a-f]{1,32})$/.exec(i.data?.custom_id ?? "");
    if (t) {
      const r = await g.answerProposal(i.guild_id, t[2]!, t[1] === "y", { id: user.id, username: user.username, permissions: i.member.permissions }, { app: i.application_id, token: i.token }, shown, buttons, i.message?.id ?? "");
      return "error" in r ? reply(r.error) : json({ type: R.DEFERRED_UPDATE });
    }
    // A server change an agent asked for: made from the guild's outbox, which then edits the message.
    const act = /^act:([yn]):(a[0-9a-f]{1,32})$/.exec(i.data?.custom_id ?? "");
    if (act) {
      const who = { id: user.id, username: user.username, permissions: i.member.permissions, roles: i.member.roles ?? [] };
      const r = await g.answerAction(i.guild_id, act[2]!, act[1] === "y", who, { app: i.application_id, token: i.token }, shown, buttons, i.message?.id ?? "");
      return "error" in r ? reply(r.error) : json({ type: R.DEFERRED_UPDATE });
    }
    const m = /^ask:([yn]):(agt_[A-Za-z0-9]+):(.+)$/.exec(i.data?.custom_id ?? "");
    if (!m) return reply("That button isn't one of mine any more.");
    const approve = m[1] === "y";
    const r = await g.answerAsk(i.guild_id, m[2]!, m[3]!, approve, { id: user.id, permissions: i.member.permissions }, { app: i.application_id, token: i.token }, shown, buttons, i.message?.id ?? "");
    if ("error" in r) return reply(r.error);
    // Acknowledged now; the answer goes to nest from the guild's outbox, which then edits the message.
    return json({ type: R.DEFERRED_UPDATE });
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
      const [rows, choices] = await Promise.all([g.roster(i.guild_id), g.templateChoices(i.guild_id, "")]);
      const lines = rows.map((a) => {
        const title = a.template_title;
        const ping = a.role_id ? `<@&${a.role_id}>` : `**${a.name}** (role deleted: reply to its messages instead)`;
        const state = a.state === "live" ? "" : ` · ${a.state}`;
        return `• ${ping} · ${title}${state} · spawned by <@${a.created_by}> <t:${Math.floor(a.created_ms / 1000)}:R>`;
      });
      // Inside Discord's 2,000 characters whatever the server has: the agents (at most 10), then as many
      // template ids as fit, and how many more /agent spawn's autocomplete has.
      const head = `${lines.length ? lines.join("\n") : "No agents here yet."}\n\n**Templates** (see them in /agent spawn)\n`;
      const ids: string[] = [];
      for (const [k, c] of choices.entries()) {
        const more = choices.length - k;
        const next = [...ids, `\`${c.value}\``].join(", ");
        if (head.length + next.length + ` and ${more} more`.length > 1900) {
          ids.push(`and ${more} more`);
          break;
        }
        ids.push(`\`${c.value}\``);
      }
      return reply(`${head}${ids.join(", ")}`.slice(0, 2000));
    }
    case "end": {
      const r = await g.end(i.guild_id, opt("name") ?? "", user.username, { app: i.application_id, token: i.token });
      return "error" in r ? reply(`Can't: ${r.error}.`) : reply(r.ok, false);
    }
    case "home": {
      const name = opt("name") ?? "";
      const channel = opt("channel");
      const r = await g.edit(i.guild_id, name, { home_channel: channel || null }, { id: user.id, username: user.username });
      if ("error" in r) return reply(`Can't: ${r.error}.`);
      return reply(channel ? `<#${channel}> is now **${name}**'s home channel: it answers every message there.` : `**${name}** has no home channel now: it answers only when pinged or replied to.`);
    }
    case "interrupt": {
      const r = await g.interrupt(i.guild_id, opt("name") ?? "");
      return "error" in r ? reply(`Can't: ${r.error}.`) : reply(r.ok);
    }
    default:
      return reply("I don't know that command.");
  }
}
