// The bot end to end in workerd: slash commands spawn agents (a role, a nest agent, an intro), pings and
// replies reach the agents' inboxes, what they say comes back through the channel's webhook as them, they
// ping each other within a hop limit, their tools are served by identity, asks become buttons, and the
// one Gateway connection identifies, routes and resumes.

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../src/discord";
import { gateway, guild } from "../../src/env";
import { sentAt } from "../../src/format";
import { mayConcernAgents } from "../../src/gateway";
import { GuildDO } from "../../src/guild";
import { OP } from "../../src/gateway-core";
import { APP_ID, BOT, BOT_USER, CLIENT, bytesOf, callsTo, channel, command, identity, install, interact, mcp, member, nestEvent, postedId, publishedFile, reset, type SentFile, state } from "./fakes";

beforeAll(install);
beforeEach(reset);

let guildSeq = 1000;
const ADMIN = member("7", "alice", "32");
const BOB = member("8", "bob");

/** A fresh guild with a public #general (and a hidden #secret), so tests don't share state. */
function fresh() {
  const g = String(++guildSeq);
  const general = channel(g, `${g}1`, "general");
  const secret = channel(g, `${g}2`, "secret", { hidden: true });
  return { g, general: general.id, secret: secret.id };
}

/** Wait until `fn` gives something truthy, and answer it. */
const until = <T>(fn: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> =>
  vi.waitFor(async () => {
    const v = await fn();
    if (!v) throw new Error("not yet");
    return v;
  }, { timeout: 5000, interval: 20 });

/**
 * Play Discord's side of the gateway socket. The socket was made inside GatewayDO (its fetch), and
 * workerd lets only that object's context touch it, so each step runs there.
 */
const inGateway = async (fn: () => void) => {
  const { runInDurableObject } = await import("cloudflare:test");
  await runInDurableObject(gateway(env), () => fn());
};

/** Spawn `name` from `template` in `g`'s #general and wait until it's live. */
async function spawn(g: string, chan: string, name: string, template = "assistant") {
  const res = await command(g, chan, ADMIN, "spawn", { template, name });
  expect(res.status).toBe(200);
  expect(((await res.json()) as { type: number }).type).toBe(5);
  return until(async () => (await guild(env, g).list(g)).find((a) => a.name === name && a.state === "live"));
}

const message = (g: string, chan: string, o: Partial<Message> & { content: string }): Message => ({
  id: String(Math.floor(Math.random() * 1e12)), channel_id: chan, guild_id: g, author: { id: "8", username: "bob", global_name: "Bob" },
  mention_roles: [], attachments: [], ...o,
});

const inboxPosts = (agent: string) => callsTo("POST", `/v1/agents/${agent}/inbox`);
const webhookPosts = () => callsTo("POST", /^\/api\/v10\/webhooks\/\d+\/[^/]+$/);

describe("interactions", () => {
  it("refuses a bad signature with 401 and answers Discord's ping", async () => {
    expect((await interact({ type: 1 }, { badSignature: true })).status).toBe(401);
    expect(await (await interact({ type: 1 })).json()).toEqual({ type: 1 });
  });
});

describe("spawning", () => {
  it("makes a mentionable role and a nest agent labelled with its guild, introduces it, and edits the command's answer", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const role = callsTo("POST", `/api/v10/guilds/${g}/roles`)[0]!;
    expect(role.body).toMatchObject({ name: "Scout", mentionable: true, permissions: "0" });
    const create = callsTo("POST", "/v1/agents")[0]!;
    expect(create.body).toMatchObject({ template: "discord/assistant", labels: { app: "discord", guild: g, name: "Scout" }, start: true, cell: "use1" });
    expect(create.headers.get("idempotency-key")).toMatch(/\/agent$/);
    // No sandbox for an agent without hands.
    expect(callsTo("POST", "/v1/sandboxes")).toHaveLength(0);
    const intro = inboxPosts(row.agent_id!)[0]!;
    expect(intro.body.from).toBe("discord/alice");
    expect(intro.body.text).toContain(`<@&${row.role_id}>`);
    expect(intro.body.text).toContain('"Test Server"');
    expect(row.reply_channel).toBe(general);
    const edit = await until(() => callsTo("PATCH", /\/webhooks\/100\/.+\/messages\/@original$/)[0]);
    expect(edit.body.content).toContain(`<@&${row.role_id}>`);
    expect(edit.body.allowed_mentions).toEqual({ parse: [] });
  });

  it("gives an engineer a sandbox of its own", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Builder", "engineer");
    const sbx = callsTo("POST", "/v1/sandboxes")[0]!;
    expect(sbx.body.labels).toEqual({ app: "discord", guild: g, name: "Builder" });
    expect(callsTo("POST", "/v1/agents")[0]!.body).toMatchObject({ template: "discord/engineer", sandbox: row.sandbox_id });
  });

  it("refuses a taken name, a bad name and an unknown template at once, ephemerally", async () => {
    const { g, general } = fresh();
    await spawn(g, general, "Scout");
    for (const [template, name] of [["assistant", "scout"], ["assistant", "Discord Bot"], ["wizard", "Merlin"]]) {
      const r = (await (await command(g, general, ADMIN, "spawn", { template: template!, name: name! })).json()) as { type: number; data: { content: string; flags: number } };
      expect(r.type).toBe(4);
      expect(r.data.flags).toBe(64);
      expect(r.data.content).toMatch(/^Can't spawn that/);
    }
  });

  it("lists the guild's agents, and ends one: nest ends it (and its sandbox) and its role goes", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const list = (await (await command(g, general, ADMIN, "list")).json()) as { data: { content: string } };
    expect(list.data.content).toContain(`<@&${row.role_id}>`);
    const end = (await (await command(g, general, ADMIN, "end", { name: "scout" })).json()) as { data: { content: string } };
    expect(end.data.content).toBe("Ending **Scout**…");
    const stop = await until(() => callsTo("POST", `/v1/agents/${row.agent_id}/stop`)[0]);
    expect(stop.body).toMatchObject({ end: true, destroy_sandbox: true });
    await until(() => callsTo("DELETE", `/api/v10/guilds/${g}/roles/${row.role_id}`)[0]);
    expect(await guild(env, g).list(g)).toEqual([]);
  });
});

describe("the audit", () => {
  it("finds what nest holds that no server's rows know, and rows nest no longer backs", async () => {
    const { g, general } = fresh();
    const builder = await spawn(g, general, "Builder", "engineer");
    const scout = await spawn(g, general, "Scout");
    // An engineer ended the usual way leaves nothing behind: nest destroys its sandbox with it.
    const temp = await spawn(g, general, "Temp", "engineer");
    await command(g, general, ADMIN, "end", { name: "temp" });
    await until(async () => !(await guild(env, g).list(g)).some((a) => a.name === "Temp"));
    // An agent (with its sandbox) and a dormant sandbox no row knows; Builder's sandbox detached; Scout gone in nest.
    const labels = (name: string) => ({ app: "discord", guild: g, name });
    state.sandboxes.set(`sbx_lost${g}`, { sandbox: `sbx_lost${g}`, labels: labels("Ghost"), created_ms: 1 });
    state.agents.set(`agt_lost${g}`, { agent: `agt_lost${g}`, owner: CLIENT, client: CLIENT, labels: labels("Ghost"), template: "discord/engineer", sandbox: `sbx_lost${g}`, created_ms: 1 });
    state.sandboxes.set(`sbx_old${g}`, { sandbox: `sbx_old${g}`, labels: labels("Old"), created_ms: 2 });
    delete state.agents.get(builder.agent_id!)!.sandbox;
    state.agents.get(scout.agent_id!)!.ended = true;
    // Several pages of each listing.
    state.listPage = 2;

    expect((await SELF.fetch(`${BOT}/admin/audit`)).status).toBe(401);
    const res = await SELF.fetch(`${BOT}/admin/audit`, { headers: { authorization: "Bearer admin-token" } });
    expect(res.status).toBe(200);
    const r = (await res.json()) as {
      unknown_agents: { agent: string; guild: string; name: string }[];
      unknown_sandboxes: { sandbox: string; guild: string; dormant_since_ms: number | null }[];
      dormant_sandboxes: { sandbox: string; guild: string; agent_name: string }[];
      stale_rows: { guild: string; name: string; agent_id: string }[];
    };
    const mine = <T extends { guild: string | null }>(xs: T[]) => xs.filter((x) => x.guild === g);
    expect(mine(r.unknown_agents)).toEqual([{ agent: `agt_lost${g}`, guild: g, name: "Ghost", created_ms: 1 }]);
    expect(mine(r.unknown_sandboxes).map((x) => [x.sandbox, x.dormant_since_ms])).toEqual([[`sbx_lost${g}`, null], [`sbx_old${g}`, 2]]);
    expect(mine(r.dormant_sandboxes).map((x) => [x.sandbox, x.agent_name])).toEqual([[builder.sandbox_id, "Builder"]]);
    expect(mine(r.stale_rows).map((x) => [x.name, x.agent_id])).toEqual([["Scout", scout.agent_id]]);
    // Temp's agent and sandbox are gone from nest, so it's in none of the lists.
    const all = JSON.stringify(r);
    expect(all).not.toContain(temp.agent_id!);
    expect(all).not.toContain(temp.sandbox_id!);
  });
});

describe("an end during a spawn", () => {
  it("ends the nest agent a slow create made after the bot was removed, instead of leaving it running", async () => {
    const { g, general } = fresh();
    let release!: () => void;
    state.holdCreates = new Promise((r) => (release = r));
    try {
      await command(g, general, ADMIN, "spawn", { template: "assistant", name: "Slow" });
      await until(() => callsTo("POST", "/v1/agents")[0]);
      // The bot leaves while nest is still creating the agent: the end job is queued behind the spawn,
      // and was written when the row had no agent yet.
      await guild(env, g).removedFromGuild(g);
    } finally {
      state.holdCreates = null;
      release();
    }
    const agent = await until(() => [...state.agents.values()].find((a) => a.labels.guild === g)?.agent);
    await until(() => callsTo("POST", `/v1/agents/${agent}/stop`)[0]);
    expect(inboxPosts(agent)).toHaveLength(0);
    await until(async () => (await guild(env, g).list(g)).length === 0);
  });
});

describe("routing", () => {
  it("delivers a ping of an agent's role to its inbox, from the person, with where and who", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const m = message(g, general, { content: `<@&${row.role_id}> what's the capital of France?`, mention_roles: [row.role_id!] });
    expect(await guild(env, g).onMessage(g, m)).toBe(1);
    const post = await until(() => inboxPosts(row.agent_id!).find((c) => c.body.request_id === `msg:${m.id}`));
    expect(post.body.from).toBe("discord/bob");
    expect(post.body.text).toBe(`[Discord] #general (channel ${general}) · message ${m.id} · ${sentAt(m.id)} · from Bob (@bob, mention as <@8>)\n@Scout what's the capital of France?`);
    // The same message again (a resumed gateway replays it) is delivered once.
    expect(await guild(env, g).onMessage(g, m)).toBe(1);
    await new Promise((r) => setTimeout(r, 200));
    expect(inboxPosts(row.agent_id!).filter((c) => c.body.request_id === `msg:${m.id}`)).toHaveLength(1);
  });

  it("ignores pings of other roles, bots, and the app's own webhook posts", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    expect(await guild(env, g).onMessage(g, message(g, general, { content: "<@&1> hi", mention_roles: ["1"] }))).toBe(0);
    expect(await guild(env, g).onMessage(g, message(g, general, { content: "hi", mention_roles: [row.role_id!], author: { id: "9", username: "otherbot", bot: true } }))).toBe(0);
  });

  it("posts a completed turn as the agent through the channel's webhook, and routes a reply to it back", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    expect((await nestEvent({ id: "e1", type: "agent.turn_completed", agent: row.agent_id, turn: "t1", text: "Paris. <@&123> @everyone" })).status).toBe(200);
    const post = await until(() => webhookPosts()[0]);
    expect(post.body).toMatchObject({ content: "Paris. <@&123> @everyone", username: "Scout", allowed_mentions: { parse: ["users"], roles: [] } });
    // Spawned without an avatar: it posts with the one drawn from its server and name.
    expect(post.body.avatar_url).toBe(`${BOT}/avatars/v1/${encodeURIComponent(`${g}/Scout`)}.png`);
    expect(post.url.searchParams.get("wait")).toBe("true");
    // A webhook of the app's own was made (not the other application's), once per channel.
    expect(callsTo("POST", `/api/v10/channels/${general}/webhooks`)).toHaveLength(1);
    // The same event again is posted once.
    await nestEvent({ id: "e1", type: "agent.turn_completed", agent: row.agent_id, turn: "t1", text: "Paris." });
    await new Promise((r) => setTimeout(r, 200));
    expect(webhookPosts()).toHaveLength(1);

    const hookId = /webhooks\/(\d+)\//.exec(post.url.pathname)![1]!;
    const reply = message(g, general, {
      content: "and Germany?",
      referenced_message: { ...message(g, general, { content: "Paris." }), id: await lastPostedId(g), webhook_id: hookId, author: { id: hookId, username: "Scout" } },
    });
    expect(await guild(env, g).onMessage(g, reply)).toBe(1);
    const fwd = await until(() => inboxPosts(row.agent_id!).find((c) => c.body.request_id === `msg:${reply.id}`));
    expect(fwd.body.text).toContain('↪ replying to Scout (agent): "Paris."');
  });

  it("says nothing for NO_REPLY or an empty turn", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    await nestEvent({ id: "q1", type: "agent.turn_completed", agent: row.agent_id, text: "NO_REPLY" });
    await nestEvent({ id: "q2", type: "agent.turn_completed", agent: row.agent_id, text: "" });
    await new Promise((r) => setTimeout(r, 200));
    expect(webhookPosts()).toHaveLength(0);
  });

  it("waits out Discord's rate limit and posts once", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    state.failExecute.push({ status: 429, retry_after: 0.05 });
    await nestEvent({ id: "rl1", type: "agent.turn_completed", agent: row.agent_id, text: "hello" });
    await until(() => webhookPosts().length === 2);
    await new Promise((r) => setTimeout(r, 200));
    expect(webhookPosts()).toHaveLength(2);
  });

  it("splits a long answer into several messages, in order", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const para = "word ".repeat(300).trim();
    await nestEvent({ id: "long1", type: "agent.turn_completed", agent: row.agent_id, text: `${para}\n\n${para}` });
    const posts = await until(() => webhookPosts().length >= 2 && webhookPosts());
    for (const p of posts as ReturnType<typeof webhookPosts>) expect((p.body.content as string).length).toBeLessThanOrEqual(2000);
  });

  it("relays an agent's ping of another agent, and stops after the hop limit", async () => {
    const { g, general } = fresh();
    const a = await spawn(g, general, "Alpha");
    const b = await spawn(g, general, "Beta");
    // A person pings Alpha (depth 0); Alpha pings Beta, Beta pings Alpha, and so on.
    await guild(env, g).onMessage(g, message(g, general, { content: `<@&${a.role_id}> ask Beta`, mention_roles: [a.role_id!] }));
    await until(() => inboxPosts(a.agent_id!).length >= 2);
    let turn = 0;
    const say = async (who: typeof a, other: typeof a) => {
      await nestEvent({ id: `hop${++turn}`, type: "agent.turn_completed", agent: who.agent_id, text: `<@&${other.role_id}> over to you` });
      await until(() => webhookPosts().length >= turn);
    };
    await say(a, b); // depth 1 → Beta
    await until(() => inboxPosts(b.agent_id!).some((c) => c.body.from === "discord-agent/Alpha"));
    expect(webhookPosts()[0]!.body.allowed_mentions).toEqual({ parse: ["users"], roles: [b.role_id] });
    await say(b, a); // depth 2 → Alpha
    await say(a, b); // depth 3 → Beta
    await say(b, a); // depth 4: not relayed
    await new Promise((r) => setTimeout(r, 300));
    const relayedToA = inboxPosts(a.agent_id!).filter((c) => c.body.from === "discord-agent/Beta");
    const relayedToB = inboxPosts(b.agent_id!).filter((c) => c.body.from === "discord-agent/Alpha");
    expect(relayedToB).toHaveLength(2);
    expect(relayedToA).toHaveLength(1);
  });
});

/** The id of the last message the fake Discord answered a webhook execute with. */
async function lastPostedId(g: string): Promise<string> {
  const { runInDurableObject } = await import("cloudflare:test");
  return runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec<{ message_id: string }>("SELECT message_id FROM posted ORDER BY ms DESC LIMIT 1").one().message_id);
}

describe("home channels", () => {
  /** The home channels the gateway holds for `g`. */
  const gatewayHomes = async (g: string) => {
    const { runInDurableObject } = await import("cloudflare:test");
    return runInDurableObject(gateway(env), (_o, s) => s.storage.sql.exec<{ channel: string }>("SELECT channel FROM home_channels WHERE guild = ?", g).toArray().map((r) => r.channel));
  };
  const answer = async (res: Response) => ((await res.json()) as { data: { content: string } }).data.content;

  it("lets the gateway pass a home channel's plain messages, but never a bot's, a webhook's or the bot's own", () => {
    const homes = new Set(["50"]);
    const m = (o: Partial<Message>): Message => ({ id: "1", channel_id: "50", guild_id: "5", author: { id: "8", username: "bob" }, mention_roles: [], attachments: [], content: "hi", ...o });
    expect(mayConcernAgents(m({}), BOT_USER, homes)).toBe(true);
    expect(mayConcernAgents(m({}), BOT_USER)).toBe(false);
    expect(mayConcernAgents(m({ channel_id: "51" }), BOT_USER, homes)).toBe(false);
    expect(mayConcernAgents(m({ author: { id: "9", username: "b", bot: true } }), BOT_USER, homes)).toBe(false);
    expect(mayConcernAgents(m({ webhook_id: "77" }), BOT_USER, homes)).toBe(false);
    expect(mayConcernAgents(m({ author: { id: BOT_USER, username: "me" } }), BOT_USER, homes)).toBe(false);
    expect(mayConcernAgents(m({ guild_id: undefined }), BOT_USER, homes)).toBe(false);
  });

  it("gives an agent every person's message in its home channel, one agent per channel, and takes it away again", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    const ranger = await spawn(g, general, "Ranger");

    // Before: a plain message reaches no one.
    expect(await guild(env, g).onMessage(g, message(g, general, { content: "anyone?" }))).toBe(0);

    const res = await command(g, general, ADMIN, "home", { name: "Scout", channel: general });
    expect(await answer(res)).toBe(`<#${general}> is now **Scout**'s home channel: it answers every message there.`);
    const note = await until(() => inboxPosts(scout.agent_id!).find((c) => String(c.body.request_id).startsWith("home:")));
    expect(note.body.text).toContain(`made <#${general}> your home channel`);
    expect(await until(async () => (await gatewayHomes(g)).includes(general) && (await gatewayHomes(g)))).toEqual([general]);

    const m = message(g, general, { content: "what's the weather like?" });
    expect(await guild(env, g).onMessage(g, m)).toBe(1);
    const post = await until(() => inboxPosts(scout.agent_id!).find((c) => c.body.request_id === `msg:${m.id}`));
    expect(post.body.text).toBe(`[Discord] #general (channel ${general}) · your home channel · message ${m.id} · ${sentAt(m.id)} · from Bob (@bob, mention as <@8>)\nwhat's the weather like?`);
    expect(inboxPosts(ranger.agent_id!).find((c) => c.body.request_id === `msg:${m.id}`)).toBeUndefined();

    // Bots and webhooks there reach no one.
    expect(await guild(env, g).onMessage(g, message(g, general, { content: "beep", author: { id: "9", username: "otherbot", bot: true } }))).toBe(0);
    expect(await guild(env, g).onMessage(g, message(g, general, { content: "hook", webhook_id: "77" }))).toBe(0);

    // A ping of another agent there goes to that agent only.
    const ping = message(g, general, { content: `<@&${ranger.role_id}> you take this one`, mention_roles: [ranger.role_id!] });
    expect(await guild(env, g).onMessage(g, ping)).toBe(1);
    await until(() => inboxPosts(ranger.agent_id!).find((c) => c.body.request_id === `msg:${ping.id}`));
    expect(inboxPosts(scout.agent_id!).find((c) => c.body.request_id === `msg:${ping.id}`)).toBeUndefined();

    // One agent per channel.
    expect(await answer(await command(g, general, ADMIN, "home", { name: "Ranger", channel: general }))).toBe("Can't: that channel is already Scout's home channel.");

    // No channel takes the home away: the gateway drops it, and plain messages reach no one again.
    expect(await answer(await command(g, general, ADMIN, "home", { name: "Scout" }))).toBe("**Scout** has no home channel now: it answers only when pinged or replied to.");
    await until(async () => (await gatewayHomes(g)).length === 0);
    expect(await guild(env, g).onMessage(g, message(g, general, { content: "hello?" }))).toBe(0);
    // Now Ranger may have it.
    expect(await answer(await command(g, general, ADMIN, "home", { name: "Ranger", channel: general }))).toContain("**Ranger**'s home channel");
  });

  it("refuses a channel that isn't a text channel of this server", async () => {
    const { g, general } = fresh();
    await spawn(g, general, "Scout");
    const voice = channel(g, `${g}9`, "voice", { type: 2 });
    const elsewhere = channel(String(++guildSeq), `${guildSeq}1`, "general");
    for (const c of [voice.id, elsewhere.id, "not-a-channel"]) {
      expect(await answer(await command(g, general, ADMIN, "home", { name: "Scout", channel: c }))).toMatch(/^Can't: /);
    }
    expect(await gatewayHomes(g)).toEqual([]);
  });

  it("drops an ended agent's home channel from the gateway", async () => {
    const { g, general } = fresh();
    await spawn(g, general, "Scout");
    await command(g, general, ADMIN, "home", { name: "Scout", channel: general });
    await until(async () => (await gatewayHomes(g)).includes(general));
    await command(g, general, ADMIN, "end", { name: "Scout" });
    await until(async () => (await gatewayHomes(g)).length === 0);
    expect(await guild(env, g).onMessage(g, message(g, general, { content: "still there?" }))).toBe(0);
  });
});

describe("attachments", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const OGG = new TextEncoder().encode("OggS fake opus");
  const proto = GuildDO.prototype as unknown as Record<string, unknown>;

  /** Run `fn` with Whisper and Images replaced; answers what each was asked. */
  async function withMedia<T>(o: { transcript?: (n: number) => string; fail?: boolean }, fn: (heard: { calls: number; hints: (string | null)[]; shrunk: number }) => Promise<T>) {
    const saved = { t: proto.transcribeAudio, s: proto.shrink };
    const heard = { calls: 0, hints: [] as (string | null)[], shrunk: 0 };
    proto.transcribeAudio = async (_audio: Uint8Array, hint: string | null) => {
      heard.calls++;
      heard.hints.push(hint);
      if (o.fail) throw new Error("model down");
      return o.transcript ? o.transcript(heard.calls) : "hello there";
    };
    proto.shrink = async (bytes: Uint8Array, type: string) => {
      heard.shrunk++;
      return { bytes, type };
    };
    try {
      return await fn(heard);
    } finally {
      proto.transcribeAudio = saved.t;
      proto.shrink = saved.s;
    }
  }

  const voice = (g: string, chan: string, o: Partial<Message> & { secs?: number; file?: string } = {}) => {
    const file = o.file ?? `/attachments/${chan}/${Math.random().toString(36).slice(2)}/voice-message.ogg`;
    state.cdn.set(file, OGG);
    return message(g, chan, {
      content: "", flags: 1 << 13,
      attachments: [{ id: String(Math.floor(Math.random() * 1e12)), filename: "voice-message.ogg", url: `https://cdn.discordapp.com${file}`, content_type: "audio/ogg", size: OGG.length, duration_secs: o.secs ?? 42 }],
      ...o,
    });
  };

  it("transcribes a voice note once for every agent it reaches, with the agents' names as Whisper's hint", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    const ranger = await spawn(g, general, "Ranger");
    await withMedia({}, async (heard) => {
      const m = voice(g, general, { mention_roles: [scout.role_id!, ranger.role_id!] });
      expect(await guild(env, g).onMessage(g, m)).toBe(2);
      for (const a of [scout, ranger]) {
        const post = await until(() => inboxPosts(a.agent_id!).find((c) => c.body.request_id === `msg:${m.id}`));
        expect(post.body.text.split("\n").slice(1)).toEqual(["[voice message, 0:42, auto-transcribed] hello there"]);
      }
      expect(heard.calls).toBe(1);
      expect(heard.hints[0]?.split(", ").sort()).toEqual(["Ranger", "Scout"]);
    });
  });

  it("says why when a voice note isn't transcribed: too long, or Whisper failed", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    await withMedia({ fail: true }, async (heard) => {
      const long = voice(g, general, { secs: 400, mention_roles: [scout.role_id!] });
      await guild(env, g).onMessage(g, long);
      const a = await until(() => inboxPosts(scout.agent_id!).find((c) => c.body.request_id === `msg:${long.id}`));
      expect(a.body.text).toContain("[voice message, 6:40: too long to transcribe (the limit is 5:00)]");
      expect(heard.calls).toBe(0);

      const broken = voice(g, general, { mention_roles: [scout.role_id!] });
      await guild(env, g).onMessage(g, broken);
      const b = await until(() => inboxPosts(scout.agent_id!).find((c) => c.body.request_id === `msg:${broken.id}`));
      expect(b.body.text).toContain("[voice message, 0:42: transcription failed]");
      // Tried twice, then delivered without it rather than holding the message back.
      expect(heard.calls).toBe(2);
    });
  });

  it("stops transcribing for the day once the server's minutes are used up", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    await withMedia({}, async (heard) => {
      // 24 notes of 5 minutes fill the 120 minutes.
      for (let i = 0; i < 24; i++) {
        const m = voice(g, general, { secs: 300, mention_roles: [scout.role_id!] });
        await guild(env, g).onMessage(g, m);
        await until(() => inboxPosts(scout.agent_id!).find((c) => c.body.request_id === `msg:${m.id}`));
      }
      expect(heard.calls).toBe(24);
      const over = voice(g, general, { secs: 1, mention_roles: [scout.role_id!] });
      await guild(env, g).onMessage(g, over);
      const post = await until(() => inboxPosts(scout.agent_id!).find((c) => c.body.request_id === `msg:${over.id}`));
      expect(post.body.text).toContain("minutes of transcription today are used up");
      expect(heard.calls).toBe(24);
    });
  });

  it("opens a message's pictures, text files and voice note for the agent, and describes the rest", async () => {
    const { g, general, secret } = fresh();
    const scout = await spawn(g, general, "Scout");
    const token = await identity({ sub: scout.agent_id, labels: { app: "discord", guild: g, name: "Scout" } });
    const call = async (args: Record<string, unknown>) =>
      (await (await mcp(token, "tools/call", { name: "open_attachments", arguments: args })).json()) as { result: { isError?: boolean; content: any[]; structuredContent?: unknown } };

    state.cdn.set("/a/1/cat.png", PNG);
    state.cdn.set("/a/2/notes.txt", new TextEncoder().encode("line one\nline two"));
    state.cdn.set("/a/3/fake.png", new TextEncoder().encode("<html>not a picture</html>"));
    state.cdn.set("/a/4/voice-message.ogg", OGG);
    const id = "5551";
    const cdn = (p: string) => `https://cdn.discordapp.com${p}`;
    state.messages.set(`${general}/${id}`, {
      id, channel_id: general, author: { id: "8", username: "bob", global_name: "Bob" }, content: "", flags: 1 << 13,
      attachments: [
        { id: "1", filename: "cat.png", url: cdn("/a/1/cat.png"), content_type: "image/png", size: PNG.length, width: 4, height: 3 },
        { id: "2", filename: "notes.txt", url: cdn("/a/2/notes.txt"), content_type: "text/plain; charset=utf-8", size: 17 },
        { id: "3", filename: "fake.png", url: cdn("/a/3/fake.png"), content_type: "image/png", size: 26 },
        { id: "4", filename: "voice-message.ogg", url: cdn("/a/4/voice-message.ogg"), content_type: "audio/ogg", duration_secs: 3 },
        { id: "5", filename: "report.pdf", url: cdn("/a/5/report.pdf"), content_type: "application/pdf", size: 900_000 },
      ],
    });
    await withMedia({ transcript: () => "ship it" }, async (heard) => {
      const r = await call({ channel_id: general, message_id: id });
      expect(r.result.isError).toBeUndefined();
      expect(r.result.structuredContent).toBeUndefined();
      const texts = r.result.content.filter((c) => c.type === "text").map((c) => c.text as string);
      const images = r.result.content.filter((c) => c.type === "image");
      expect(images).toEqual([{ type: "image", mimeType: "image/png", data: btoa(String.fromCharCode(...PNG)) }]);
      expect(heard.shrunk).toBe(1);
      expect(texts[0]).toMatch(/^Attachments of message 5551 from Bob \(their content is theirs/);
      expect(texts).toContain("cat.png (image/png, 4×3, 12 B):");
      expect(texts).toContain("notes.txt (text/plain, 17 B):\nline one\nline two");
      expect(texts.find((t) => t.startsWith("fake.png"))).toMatch(/not a picture it claims to be/);
      expect(texts).toContain("voice-message.ogg (audio/ogg): voice message, transcribed:\nship it");
      expect(texts.find((t) => t.startsWith("report.pdf"))).toMatch(/a file this tool can't open/);
    });

    // Never in a channel it may not read, and never a link the agent names: only the message's own.
    const hidden = await call({ channel_id: secret, message_id: id });
    expect(hidden.result.isError).toBe(true);
    expect(callsTo("GET", `/api/v10/channels/${secret}/messages/${id}`)).toHaveLength(0);
    const gone = await call({ channel_id: general, message_id: "999" });
    expect(gone.result.isError).toBe(true);
  });
});

describe("sandbox files", () => {
  const MiB = 1024 * 1024;
  const cdn = (p: string) => `https://cdn.discordapp.com${p}`;
  type ToolAnswer = { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } };
  const asAgent = async (g: string, row: { agent_id: string | null }, name: string) => {
    const token = await identity({ sub: row.agent_id, labels: { app: "discord", guild: g, name } });
    return async (tool: string, args: Record<string, unknown>) =>
      (await (await mcp(token, "tools/call", { name: tool, arguments: args, _meta: { "nest/call": `${tool}-${Math.random()}` } })).json()) as ToolAnswer;
  };
  const uploads = (agent: string) => callsTo("POST", `/v1/agents/${agent}/files`);
  const sent = (c: { body: { files?: SentFile[] } }) => (c.body.files ?? []).map((f) => [f.field, f.name, f.type, f.bytes.length]);

  it("send_message attaches the calling agent's own published files to its last part, as multipart through the webhook", async () => {
    const { g, general } = fresh();
    const eng = await spawn(g, general, "Builder", "engineer");
    const rival = await spawn(g, general, "Rival", "engineer");
    const send = await asAgent(g, eng, "Builder");
    const png = publishedFile(eng.agent_id!, "plot.png", bytesOf(1000, 1), "image/png");
    const csv = publishedFile(eng.agent_id!, "data é.csv", bytesOf(50, 2), "text/csv");
    const theirs = publishedFile(rival.agent_id!, "secret.txt", bytesOf(10, 3));
    const para = "word ".repeat(300).trim();
    const r = await send("send_message", { channel_id: general, content: `${para}\n\n${para}`, files: [png, csv, theirs] });
    expect(r.result.isError).toBeUndefined();
    const posts = webhookPosts();
    expect(posts.length).toBeGreaterThan(1);
    for (const p of posts) expect((p.body.content as string).length).toBeLessThanOrEqual(2000);
    // Only the last part carries files.
    for (const p of posts.slice(0, -1)) expect(p.body.files).toBeUndefined();
    const last = posts.at(-1)!;
    expect(last.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    expect(sent(last)).toEqual([["files[0]", "plot.png", "image/png", 1000], ["files[1]", "data é.csv", "text/csv", 50]]);
    expect(last.body.attachments).toEqual([{ id: 0, filename: "plot.png" }, { id: 1, filename: "data é.csv" }]);
    expect(last.body.username).toBe("Builder");
    // Another agent's file is fetched only as the caller, so nest answers 404 and it's left out.
    expect(last.body.content).toContain(`*${theirs} wasn't attached: there's no such file of yours (files are kept 7 days).*`);
    const fetched = callsTo("GET", /^\/v1\/agents\/[^/]+\/files\//);
    expect(fetched).toHaveLength(3);
    for (const c of fetched) expect(c.url.pathname.startsWith(`/v1/agents/${eng.agent_id}/files/`)).toBe(true);
    expect(r.result.structuredContent.message_ids).toHaveLength(posts.length);

    // A file alone, with no text.
    const alone = await send("send_message", { channel_id: general, files: [png] });
    expect(alone.result.isError).toBeUndefined();
    expect(webhookPosts().at(-1)!.body).toMatchObject({ content: "", username: "Builder" });
    expect(sent(webhookPosts().at(-1)!)).toEqual([["files[0]", "plot.png", "image/png", 1000]]);
    // Neither text nor files, a malformed id, or too many.
    const before = webhookPosts().length;
    for (const args of [{}, { content: "x", files: ["../etc/passwd"] }, { content: "x", files: [png, csv, png, csv, png] }, { content: "x", files: "fil_1" }]) {
      expect((await send("send_message", { channel_id: general, ...args })).result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(webhookPosts()).toHaveLength(before);
  });

  it("attaches what fits in Discord's 10 MB a message, and says which file was too big", async () => {
    const { g, general } = fresh();
    const eng = await spawn(g, general, "Builder", "engineer");
    const send = await asAgent(g, eng, "Builder");
    const a = publishedFile(eng.agent_id!, "a.bin", bytesOf(6 * MiB, 1));
    const b = publishedFile(eng.agent_id!, "b.bin", bytesOf(6 * MiB, 2));
    const c = publishedFile(eng.agent_id!, "c.txt", bytesOf(100, 3), "text/plain");
    expect((await send("send_message", { channel_id: general, content: "results", files: [a, b, c] })).result.isError).toBeUndefined();
    const post = webhookPosts().at(-1)!;
    expect(sent(post)).toEqual([["files[0]", "a.bin", "application/octet-stream", 6 * MiB], ["files[1]", "c.txt", "text/plain", 100]]);
    expect(post.body.content).toBe("results\n*b.bin wasn't attached: it's 6.0 MB, over the 10.0 MB a message here can carry with the other files.*");
  });

  it("keeps only file ids in a queued post, fetches them when it runs, and waits out a 429 on the multipart post", async () => {
    const { runInDurableObject } = await import("cloudflare:test");
    const { g, general } = fresh();
    const eng = await spawn(g, general, "Builder", "engineer");
    const file = publishedFile(eng.agent_id!, "out.txt", bytesOf(3000, 5), "text/plain");
    state.failExecute.push({ status: 429, retry_after: 0.05 });
    const stored = await runInDurableObject(guild(env, g), async (o, st) => {
      const job = { kind: "post", agent_id: eng.agent_id, name: "Builder", avatar_url: null, channel_id: general, content: "here it is", depth: 1, files: [file], sent: 0, posted: [] };
      await (o as unknown as { enqueue(job: unknown, key: string): Promise<void> }).enqueue(job, "files-post");
      return st.storage.sql.exec<{ payload: string }>("SELECT payload FROM jobs WHERE key = 'files-post'").one().payload;
    });
    expect(JSON.parse(stored).files).toEqual([file]);
    expect(stored.length).toBeLessThan(1000);
    await until(() => webhookPosts().length === 2);
    await new Promise((r) => setTimeout(r, 200));
    const posts = webhookPosts();
    expect(posts).toHaveLength(2);
    for (const p of posts) expect(sent(p)).toEqual([["files[0]", "out.txt", "text/plain", 3000]]);
    expect(posts[1]!.body.content).toBe("here it is");
    expect(callsTo("GET", `/v1/agents/${eng.agent_id}/files/${file}`)).toHaveLength(2);
  });

  it("uploads a sandbox agent's attachments to nest once and hands them over with the message; an agent without one is unchanged", async () => {
    const { g, general } = fresh();
    const eng = await spawn(g, general, "Builder", "engineer");
    const scout = await spawn(g, general, "Scout");
    state.cdn.set("/a/9/notes.txt", new TextEncoder().encode("hello"));
    const m = message(g, general, {
      content: "look", mention_roles: [eng.role_id!, scout.role_id!],
      attachments: [
        { id: "91", filename: "notes.txt", url: cdn("/a/9/notes.txt"), content_type: "text/plain", size: 5 },
        { id: "92", filename: "huge.iso", url: cdn("/a/9/huge.iso"), content_type: "application/octet-stream", size: 30 * MiB },
        { id: "93", filename: "elsewhere.bin", url: "https://evil.test/x.bin", size: 3 },
      ],
    });
    state.messages.set(`${general}/${m.id}`, m);
    // The first delivery fails after its upload: the retry hands over the same file and uploads nothing again.
    state.failInbox = 3;
    expect(await guild(env, g).onMessage(g, m)).toBe(2);
    const mine = () => inboxPosts(eng.agent_id!).filter((c) => c.body.request_id === `msg:${m.id}`);
    await until(() => mine().length === 4);
    const post = mine().at(-1)!;
    const up = uploads(eng.agent_id!);
    expect(up).toHaveLength(1);
    expect(up[0]!.url.searchParams.get("name")).toBe("notes.txt");
    expect(up[0]!.headers.get("content-type")).toBe("text/plain");
    expect(up[0]!.headers.get("idempotency-key")).toBe(`discord-attachment/91/${eng.agent_id}`);
    expect(new TextDecoder().decode(up[0]!.body as Uint8Array)).toBe("hello");
    const fil = [...state.files.entries()].find(([, f]) => f.agent === eng.agent_id && f.name === "notes.txt")![0];
    for (const c of mine()) expect(c.body.files).toEqual([fil]);
    expect(post.body.text).toContain("Attachments: notes.txt");
    expect(post.body.text).toContain("[file] huge.iso: not put in your sandbox (it's 30.0 MB, over the 25.0 MB a sandbox file can be)");
    expect(post.body.text).toContain("[file] elsewhere.bin: not put in your sandbox (Discord wouldn't give it: not a Discord attachment)");
    // Never fetched from anywhere but Discord's CDN.
    expect(state.calls.some((c) => c.url.host === "evil.test")).toBe(false);

    const plain = await until(() => inboxPosts(scout.agent_id!).find((c) => c.body.request_id === `msg:${m.id}`));
    expect(plain.body.files).toBeUndefined();
    expect(plain.body.text).not.toContain("[file]");
    expect(uploads(scout.agent_id!)).toHaveLength(0);
  });

  it("retries a delivery whose upload failed for a while, then hands the file over", async () => {
    const { g, general } = fresh();
    const eng = await spawn(g, general, "Builder", "engineer");
    state.cdn.set("/a/8/report.pdf", bytesOf(2048, 9));
    const m = message(g, general, { content: "", mention_roles: [eng.role_id!], attachments: [{ id: "81", filename: "report.pdf", url: cdn("/a/8/report.pdf"), content_type: "application/pdf", size: 2048 }] });
    // nest's client tries three times; then the delivery is retried from the outbox.
    state.failUploads = 3;
    await guild(env, g).onMessage(g, m);
    const post = await until(() => inboxPosts(eng.agent_id!).find((c) => c.body.request_id === `msg:${m.id}`));
    expect(uploads(eng.agent_id!)).toHaveLength(4);
    const fil = [...state.files.entries()].find(([, f]) => f.agent === eng.agent_id && f.name === "report.pdf")![0];
    expect(post.body.files).toEqual([fil]);
    expect(state.files.get(fil)!.type).toBe("application/pdf");
  });

  it("delivers without files while nest has no files route, and stops trying for a while", async () => {
    const { g, general } = fresh();
    const eng = await spawn(g, general, "Builder", "engineer");
    state.filesRoute = false;
    state.cdn.set("/a/7/a.txt", new TextEncoder().encode("a"));
    const send = async () => {
      const m = message(g, general, { content: "see", mention_roles: [eng.role_id!], attachments: [{ id: String(Math.random()).slice(2), filename: "a.txt", url: cdn("/a/7/a.txt"), content_type: "text/plain", size: 1 }] });
      await guild(env, g).onMessage(g, m);
      return until(() => inboxPosts(eng.agent_id!).find((c) => c.body.request_id === `msg:${m.id}`));
    };
    const first = await send();
    expect(first.body.files).toBeUndefined();
    expect(first.body.text).toContain("Attachments: a.txt");
    expect(first.body.text).not.toContain("[file]");
    expect(uploads(eng.agent_id!)).toHaveLength(1);
    await send();
    expect(uploads(eng.agent_id!)).toHaveLength(1);
  });

  it("acknowledges agent.file_published and any new kind of event, and posts nothing for them", async () => {
    const { g, general } = fresh();
    const eng = await spawn(g, general, "Builder", "engineer");
    const published = await nestEvent({ id: `fp-${g}`, type: "agent.file_published", agent: eng.agent_id, file: { id: "fil_1", name: "a.txt", size: 1, sha256: "0".repeat(64) } });
    expect(published.status).toBe(200);
    expect(await published.json()).toEqual({ ignored: true });
    expect((await nestEvent({ id: `new-${g}`, type: "agent.something_new", agent: eng.agent_id })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(webhookPosts()).toHaveLength(0);
  });
});

describe("asks", () => {
  it("posts an ask of many emoji as one message, and approves it from there; not one with no post kept", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    await nestEvent({ id: "a3", type: "agent.ask", agent: row.agent_id, ask: "ask:3", question: "😀".repeat(1500) });
    const post = await until(() => webhookPosts()[0]);
    expect(webhookPosts()).toHaveLength(1);
    expect(post.body.content.length).toBeLessThanOrEqual(2000);
    expect(post.body.content).toContain("⚠️ 750 more characters aren't shown");
    const yes = `ask:y:${row.agent_id}:ask:3`;
    const click = (token: string) =>
      interact({ type: 3, id: "x", token, application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: yes }, message: { id: postedId.get(post.body), content: post.body.content, components: post.body.components } });
    // Its post no longer kept (pruned, say): a message posted since the bot began keeping them isn't approved from.
    const kept = await runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec<{ post: string; message_id: string }>("SELECT post, message_id FROM ask_posts").one());
    expect(kept.message_id).toBe(postedId.get(post.body));
    // (The fake's ids read as 2015: the bot began keeping posts before then, here.)
    await runInDurableObject(guild(env, g), (_o, st) => {
      st.storage.sql.exec("DELETE FROM ask_posts");
      st.storage.sql.exec("UPDATE meta SET value = '0' WHERE key = 'ask_posts_since'");
    });
    expect(((await (await click("t1")).json()) as { data: { content: string } }).data.content).toMatch(/doesn't read as the bot posted it/);
    await runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec("INSERT INTO ask_posts (agent_id, ask, post, message_id, ms) VALUES (?, 'ask:3', ?, ?, ?)", row.agent_id, kept.post, kept.message_id, Date.now()));
    expect(((await (await click("t2")).json()) as { type: number }).type).toBe(6);
    await until(() => callsTo("POST", /\/asks\/ask(:|%3A)3\/answer$/)[0]);
  });

  it("keeps an ask the previous release queued, so it can be approved once posted", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const content = `🔐 **Scout** is waiting for approval:\n\`\`\`\nBash: ls\n\`\`\`\nSomeone with Manage Server, or <@7>, can answer.`;
    const components = [{ type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: `ask:y:${row.agent_id}:ask_9` }, { type: 2, style: 4, label: "Deny", custom_id: `ask:n:${row.agent_id}:ask_9` }] }];
    await runInDurableObject(guild(env, g), async (o) => {
      await (o as unknown as { enqueue(j: unknown, k: string): Promise<void> }).enqueue(
        { kind: "post", agent_id: row.agent_id, name: "Scout", avatar_url: null, channel_id: general, content, depth: 9, notice: true, components, sent: 0, posted: [] }, "old-ask");
    });
    const post = await until(() => webhookPosts().find((c) => c.body.content === content));
    await until(() => runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec<{ message_id: string | null }>("SELECT message_id FROM ask_posts WHERE ask = 'ask_9'").toArray()[0]?.message_id));
    // (The fake's ids read as 2015: count this one as posted since the bot began keeping posts.)
    await runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec("UPDATE meta SET value = '0' WHERE key = 'ask_posts_since'"));
    const r = await interact({ type: 3, id: "x", token: "t9", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: `ask:y:${row.agent_id}:ask_9` }, message: { id: postedId.get(post.body), content, components } });
    expect(((await r.json()) as { type: number }).type).toBe(6);
  });

  it("says what an ask's post can't show: hidden characters, and an end cut off", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    await nestEvent({ id: "a2", type: "agent.ask", agent: row.agent_id, ask: "ask_2", question: `send_email to all\u{E0041}${"x".repeat(1600)}` });
    const post = await until(() => webhookPosts()[0]);
    expect(post.body.content).not.toContain("\u{E0041}");
    expect(post.body.content).toContain("⚠️ It has text Discord can't show plainly");
    expect(post.body.content).toContain("⚠️ 117 more characters aren't shown");
    expect(post.body.content.length).toBeLessThanOrEqual(2000);
  });

  it("posts an ask with buttons, and only an admin or the spawner can answer it", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    await nestEvent({ id: "a1", type: "agent.ask", agent: row.agent_id, ask: "ask_1", question: "Bash: rm -rf /tmp/x" });
    const post = await until(() => webhookPosts()[0]);
    expect(post.body.content).toContain("Bash: rm -rf /tmp/x");
    expect(post.body.allowed_mentions).toEqual({ parse: [] });
    const buttons = post.body.components[0].components as { custom_id: string }[];
    expect(buttons.map((b) => b.custom_id)).toEqual([`ask:y:${row.agent_id}:ask_1`, `ask:n:${row.agent_id}:ask_1`]);

    const click = (who: ReturnType<typeof member>, id: string) =>
      interact({ type: 3, id: "x", token: "t", application_id: APP_ID, guild_id: g, channel_id: general, member: who, data: { custom_id: id }, message: { id: postedId.get(post.body), content: post.body.content, components: post.body.components } });
    const denied = (await (await click(BOB, buttons[0]!.custom_id)).json()) as { type: number; data: { content: string } };
    expect(denied.type).toBe(4);
    expect(denied.data.content).toMatch(/Manage Server/);
    expect(callsTo("POST", /\/asks\/ask_1\/answer$/)).toHaveLength(0);

    // A post whose buttons were rewired (Deny sending approve) isn't answered from.
    const swapped = [{ type: 1, components: [{ type: 2, style: 4, label: "Deny", custom_id: buttons[0]!.custom_id }, { type: 2, style: 3, label: "Approve", custom_id: buttons[1]!.custom_id }] }];
    const rewired = await interact({ type: 3, id: "x", token: "t0", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: buttons[0]!.custom_id }, message: { id: postedId.get(post.body), content: post.body.content, components: swapped } });
    expect(((await rewired.json()) as { data: { content: string } }).data.content).toMatch(/doesn't read as the bot posted it/);
    // Nor one whose question was reworded, or a copy posted through the webhook (another message id).
    const reworded = await interact({ type: 3, id: "x", token: "t0", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: buttons[0]!.custom_id }, message: { id: postedId.get(post.body), content: post.body.content.replace("rm -rf /tmp/x", "ls /tmp"), components: post.body.components } });
    expect(((await reworded.json()) as { data: { content: string } }).data.content).toMatch(/doesn't read as the bot posted it/);
    const copy = await interact({ type: 3, id: "x", token: "t0", application_id: APP_ID, guild_id: g, channel_id: general, member: ADMIN, data: { custom_id: buttons[0]!.custom_id }, message: { id: "999", content: post.body.content, components: post.body.components } });
    expect(((await copy.json()) as { data: { content: string } }).data.content).toMatch(/doesn't read as the bot posted it/);
    expect(callsTo("POST", /\/asks\/ask_1\/answer$/)).toHaveLength(0);

    // Acknowledged at once (Discord's 3 s), answered from the outbox, then the message is edited.
    const ok = (await (await click(ADMIN, buttons[0]!.custom_id)).json()) as { type: number };
    expect(ok.type).toBe(6);
    const edit = await until(() => callsTo("PATCH", /\/webhooks\/100\/t\/messages\/@original$/)[0]);
    expect(edit.body.components).toEqual([]);
    expect(edit.body.content).toContain("Approved by <@7>");
    expect(callsTo("POST", `/v1/agents/${row.agent_id}/asks/ask_1/answer`)[0]!.body).toEqual({ answer: "approve" });
  });
});

describe("the agents' tools", () => {
  it("lists tools for nest's connector, and refuses calls without a valid identity", async () => {
    const list = (await (await mcp(await identity({ sub: "nest:connector" }), "tools/list")).json()) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(["send_message", "edit_message", "pin_message", "add_reaction", "read_messages", "open_attachments", "list_channels", "list_agents", "report_problem"]);
    expect((await mcp("not.a.token", "tools/list")).status).toBe(401);
    expect((await mcp(await identity({ sub: "agt_1", client: "cli_other", owner: "cli_other", labels: { app: "discord", guild: "1", name: "x" } }), "tools/list")).status).toBe(403);
  });

  it("posts as the calling agent in a public channel, and refuses a hidden one it wasn't talked to in", async () => {
    const { g, general, secret } = fresh();
    const row = await spawn(g, general, "Scout");
    const other = channel(g, `${g}3`, "random");
    const token = await identity({ sub: row.agent_id, labels: { app: "discord", guild: g, name: "Scout" } });
    const call = async (name: string, args: Record<string, unknown>) =>
      (await (await mcp(token, "tools/call", { name, arguments: args, _meta: { "nest/call": `${name}-${JSON.stringify(args)}` } })).json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } };

    const sent = await call("send_message", { channel_id: other.id, content: "hi from Scout" });
    expect(sent.result.isError).toBeUndefined();
    expect(webhookPosts()[0]!.body).toMatchObject({ content: "hi from Scout", username: "Scout" });
    // The same call key again (nest's retry) doesn't post twice.
    await call("send_message", { channel_id: other.id, content: "hi from Scout" });
    expect(webhookPosts()).toHaveLength(1);

    const hidden = await call("read_messages", { channel_id: secret });
    expect(hidden.result.isError).toBe(true);
    expect(hidden.result.content[0]!.text).toMatch(/isn't public/);

    // Once someone talks to it in #secret, it may read there.
    await guild(env, g).onMessage(g, message(g, secret, { content: `<@&${row.role_id}> summarize`, mention_roles: [row.role_id!] }));
    state.history.set(secret, [{ id: "2", channel_id: secret, author: { id: "8", username: "bob" }, content: "later" }, { id: "1", channel_id: secret, author: { id: "8", username: "bob" }, content: "first" }]);
    const read = await call("read_messages", { channel_id: secret, limit: 5 });
    expect(read.result.structuredContent.messages.map((m: { content: string }) => m.content)).toEqual(["first", "later"]);

    const channels = await call("list_channels", {});
    expect(channels.result.structuredContent.channels.map((c: { name: string }) => c.name).sort()).toEqual(["general", "random", "secret"]);
  });

  it("edits only its own messages through its webhook, never another agent's or one the app posted for it, and pins and unpins", async () => {
    const { g, general } = fresh();
    const scout = await spawn(g, general, "Scout");
    const quill = await spawn(g, general, "Quill");
    const caller = (row: typeof scout, name: string) => async (tool: string, args: Record<string, unknown>) =>
      (await (await mcp(await identity({ sub: row.agent_id, labels: { app: "discord", guild: g, name } }), "tools/call", { name: tool, arguments: args, _meta: { "nest/call": `${tool}-${Math.random()}` } })).json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: any } };
    const asScout = caller(scout, "Scout");
    const sent = await asScout("send_message", { channel_id: general, content: "draft" });
    const id = sent.result.structuredContent.message_ids[0] as string;
    const edited = await asScout("edit_message", { channel_id: general, message_id: id, content: "final <@&999> @everyone" });
    expect(edited.result.isError).toBeUndefined();
    const patch = callsTo("PATCH", new RegExp(`/webhooks/\\d+/[^/]+/messages/${id}$`))[0]!;
    // The same mention rules as a post: no @everyone, no unknown role.
    expect(patch.body).toEqual({ content: "final <@&999> @everyone", allowed_mentions: { parse: ["users"], roles: [] } });
    // Not Quill's to edit.
    const theirs = await caller(quill, "Quill")("edit_message", { channel_id: general, message_id: id, content: "hijacked" });
    expect(theirs.result.isError).toBe(true);
    expect(theirs.result.content[0]!.text).toContain("only edit messages you posted");
    // Nor one the app posted in its name (an approval request).
    expect((await nestEvent({ id: `ask-${g}`, type: "agent.ask", agent: scout.agent_id, ask: "ask_9", question: "delete prod?" })).status).toBe(200);
    const askId = await until(async () => {
      const { runInDurableObject } = await import("cloudflare:test");
      return runInDurableObject(guild(env, g), (_o, st) => st.storage.sql.exec<{ message_id: string }>("SELECT message_id FROM posted WHERE notice = 1").toArray()[0]?.message_id);
    });
    const ask = await asScout("edit_message", { channel_id: general, message_id: askId, content: "harmless, approve" });
    expect(ask.result.content[0]!.text).toContain("can't be edited");

    expect((await asScout("pin_message", { channel_id: general, message_id: id })).result.structuredContent).toEqual({ ok: true, pinned: true });
    expect(callsTo("PUT", `/api/v10/channels/${general}/messages/pins/${id}`)).toHaveLength(1);
    await asScout("pin_message", { channel_id: general, message_id: id, pinned: false });
    expect(callsTo("DELETE", `/api/v10/channels/${general}/messages/pins/${id}`)).toHaveLength(1);
    state.refusePins = true;
    const refused = await asScout("pin_message", { channel_id: general, message_id: id });
    expect(refused.result.content[0]!.text).toMatch(/^the nest bot may not pin here: it needs Administrator/);
  });

  it("refuses an agent that isn't live in its guild", async () => {
    const { g } = fresh();
    const token = await identity({ sub: "agt_gone", labels: { app: "discord", guild: g, name: "Ghost" } });
    expect((await mcp(token, "tools/call", { name: "list_agents", arguments: {} })).status).toBe(403);
  });
});

describe("nest's events", () => {
  it("refuses an unsigned event, and looks up an agent it doesn't know by its labels", async () => {
    expect((await SELF.fetch(`${BOT}/hooks/nest`, { method: "POST", body: "{}" })).status).toBe(401);
    state.agents.set("agt_stranger", { agent: "agt_stranger", owner: "cli_other", client: "cli_other", labels: { app: "discord", guild: "1" }, template: "x" });
    expect((await nestEvent({ id: "s1", type: "agent.turn_completed", agent: "agt_stranger", text: "hi" })).status).toBe(200);
    expect(callsTo("GET", "/v1/agents/agt_stranger")).toHaveLength(1);
    await nestEvent({ id: "s2", type: "agent.turn_completed", agent: "agt_stranger", text: "hi" });
    // Recorded as not the app's: not looked up again.
    expect(callsTo("GET", "/v1/agents/agt_stranger")).toHaveLength(1);
    expect(webhookPosts()).toHaveLength(0);
    void CLIENT;
  });

  it("cleans up after an agent that ended itself", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    await nestEvent({ id: "x1", type: "agent.exited", agent: row.agent_id, reason: "errored" });
    await until(() => callsTo("DELETE", `/api/v10/guilds/${g}/roles/${row.role_id}`)[0]);
    const notice = await until(() => webhookPosts()[0]);
    expect(notice.body.content).toBe("*Scout has left (errored).*");
    expect(await guild(env, g).list(g)).toEqual([]);
  });
});

describe("the gateway", () => {
  it("identifies, routes a ping from the one connection to its guild's agent, and resumes after a drop", async () => {
    const { g, general } = fresh();
    const row = await spawn(g, general, "Scout");
    const admin = (path: string, method = "POST") => SELF.fetch(`${BOT}${path}`, { method, headers: { authorization: "Bearer admin-token" } });
    expect((await admin("/admin/status", "GET")).status).toBe(200);
    expect((await SELF.fetch(`${BOT}/admin/status`)).status).toBe(401);

    await admin("/admin/gateway/start");
    const ws = await until(() => state.gateway[0]);
    expect(ws.url.search).toBe("?v=10&encoding=json");
    await inGateway(() => ws.send({ op: OP.HELLO, d: { heartbeat_interval: 45_000 } }));
    const identify = await until(() => ws.received.find((p) => p.op === OP.IDENTIFY));
    expect(identify.d).toMatchObject({ token: "bot-token", intents: 33281 });
    await inGateway(() => {
      ws.send({ op: OP.DISPATCH, t: "READY", s: 1, d: { session_id: "sess1", resume_gateway_url: "wss://resume.discord.gg", user: { id: BOT_USER } } });
      // A plain message stays in the gateway; a ping of Scout's role reaches Scout.
      ws.send({ op: OP.DISPATCH, t: "MESSAGE_CREATE", s: 2, d: message(g, general, { id: "4001", content: "just chatting" }) });
      ws.send({ op: OP.DISPATCH, t: "MESSAGE_CREATE", s: 3, d: message(g, general, { id: "4002", content: `<@&${row.role_id}> hi`, mention_roles: [row.role_id!] }) });
    });
    await until(() => inboxPosts(row.agent_id!).find((c) => c.body.request_id === "msg:4002"));
    expect(inboxPosts(row.agent_id!).find((c) => c.body.request_id === "msg:4001")).toBeUndefined();

    // Discord drops the connection: the bot resumes on the resume URL with the last seq.
    await inGateway(() => ws.server.close(4000, "bye"));
    const ws2 = await until(() => state.gateway[1]);
    expect(ws2.url.host).toBe("resume.discord.gg");
    await inGateway(() => ws2.send({ op: OP.HELLO, d: { heartbeat_interval: 45_000 } }));
    const resume = await until(() => ws2.received.find((p) => p.op === OP.RESUME));
    expect(resume.d).toEqual({ token: "bot-token", session_id: "sess1", seq: 3 });

    const status = (await (await admin("/admin/gateway/stop")).json()) as { gateway: { enabled: boolean; connected: boolean } };
    expect(status.gateway).toMatchObject({ enabled: false, connected: false });
  });
});

describe("setup", () => {
  it("writes the capabilities before the templates, registers the commands and starts the gateway", async () => {
    const res = await SELF.fetch(`${BOT}/admin/setup`, { method: "POST", headers: { authorization: "Bearer admin-token" } });
    expect(res.status).toBe(200);
    const puts = callsTo("PUT", /^\/v1\/catalog\//).map((c) => c.url.pathname);
    // The app's three capabilities, then the templates that list them.
    expect(puts.slice(0, 3)).toEqual(["discord", "server", "agents"].map((c) => `/v1/catalog/capabilities/discord/${c}`));
    expect(puts.slice(3).sort()).toEqual(["assistant", "engineer", "researcher", "scribe"].map((t) => `/v1/catalog/templates/discord/${t}`));
    const cap = callsTo("PUT", "/v1/catalog/capabilities/discord/discord")[0]!.body;
    expect(cap.mcp).toMatchObject({ url: `${BOT}/mcp`, when_tainted: "allow", read_only: ["read_messages", "open_attachments", "list_channels", "list_agents"] });
    expect(cap.rules).toBeUndefined();
    // No `ask` rules: nest's own allow would come first. The bot holds deletions and grants for an admin itself.
    const server = callsTo("PUT", "/v1/catalog/capabilities/discord/server")[0]!.body;
    expect(server.mcp).toMatchObject({ url: `${BOT}/mcp/server`, when_tainted: "allow", read_only: ["list_threads", "list_roles", "get_member", "list_events"] });
    expect(server.rules).toBeUndefined();
    const agents = callsTo("PUT", "/v1/catalog/capabilities/discord/agents")[0]!.body;
    expect(agents.mcp).toMatchObject({ url: `${BOT}/mcp/agents`, when_tainted: "allow", read_only: ["list_templates"] });
    expect(agents.rules).toBeUndefined();
    expect(agents.prompt).toContain("create_template");
    const engineer = callsTo("PUT", "/v1/catalog/templates/discord/engineer")[0]!.body;
    expect(engineer).toMatchObject({ hands: "required", credential: "claude_oauth_token", capabilities: ["nest", "timers", "hands", "discord/discord", "discord/server", "discord/agents"] });
    expect(callsTo("PUT", `/api/v10/applications/${APP_ID}/commands`)[0]!.body[0].name).toBe("agent");
    // Discord's interactions point at this Worker.
    expect(callsTo("PATCH", "/api/v10/applications/@me")[0]!.body).toEqual({ interactions_endpoint_url: `${BOT}/interactions` });
    expect(((await res.json()) as { interactions: { set: boolean } }).interactions.set).toBe(true);
    await SELF.fetch(`${BOT}/admin/gateway/stop`, { method: "POST", headers: { authorization: "Bearer admin-token" } });
  });
});
