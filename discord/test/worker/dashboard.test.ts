// The dashboard's sign-in and API: Discord OAuth through the real routes, who may see and configure which
// servers, writes only from the page's own origin, and spawning, editing and ending agents from the page.

import { env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { directory, guild, sessions } from "../../src/env";
import { BOT, callsTo, channel, identity, install, mcp, reset, signIn, state } from "./fakes";

beforeAll(install);
beforeEach(reset);

let seq = 5000;
const MANAGE = "32";

/** A user who manages one server the bot is in, one it isn't in, and is a plain member of a third. */
async function world() {
  const n = ++seq;
  const g = String(n * 10 + 1);
  const away = String(n * 10 + 2);
  const member = String(n * 10 + 3);
  state.botGuilds.add(g).add(member);
  const general = channel(g, `${g}1`, "general").id;
  channel(g, `${g}2`, "staff", { hidden: true });
  const user = {
    user: { id: `u${n}`, username: `alice${n}`, global_name: "Alice", avatar: null },
    guilds: [
      { id: g, name: "Workshop", icon: null, owner: false, permissions: MANAGE },
      { id: away, name: "Elsewhere", icon: null, owner: true, permissions: "0" },
      { id: member, name: "Just a member", icon: null, owner: false, permissions: "1024" },
    ],
  };
  // The bot was just added to them: the gateway's GUILD_CREATE clears the directory's cache.
  await directory(env).forgetBotGuilds();
  return { g, away, member, general, user, code: `c${n}` };
}

const get = (path: string, cookie: string) => SELF.fetch(`${BOT}${path}`, { headers: { cookie } });
const send = (method: string, path: string, cookie: string, body?: unknown, origin: string | null = BOT) =>
  SELF.fetch(`${BOT}${path}`, {
    method, headers: { cookie, "content-type": "application/json", ...(origin ? { origin } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const until = <T>(fn: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> =>
  vi.waitFor(async () => {
    const v = await fn();
    if (!v) throw new Error("not yet");
    return v;
  }, { timeout: 5000, interval: 20 });

describe("signing in", () => {
  it("sends you to Discord asking only for identify and guilds, with a state only this browser holds", async () => {
    const res = await SELF.fetch(`${BOT}/auth/login`, { redirect: "manual" });
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(to.searchParams.get("scope")).toBe("identify guilds");
    expect(to.searchParams.get("redirect_uri")).toBe(`${BOT}/auth/callback`);
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain(`__Host-oauth-state=${to.searchParams.get("state")}`);
    expect(cookie).toMatch(/HttpOnly; Secure; SameSite=Lax/);
  });

  it("refuses a callback whose state this browser didn't start, and makes no session", async () => {
    const { user, code } = await world();
    state.oauth.set(code, user);
    const res = await SELF.fetch(`${BOT}/auth/callback?code=${code}&state=forged`, { redirect: "manual", headers: { cookie: "__Host-oauth-state=mine" } });
    expect(res.headers.get("location")).toBe("/?signin=failed");
    expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-session="))).toBe(false);
  });

  it("signs you in, stores only the session id's hash, and signs you out", async () => {
    const { user, code } = await world();
    const cookie = await signIn(code, user);
    const id = cookie.split("=")[1]!;
    expect(id.length).toBeGreaterThanOrEqual(40);
    await runInDurableObject(sessions(env), (_o, st) => {
      const rows = st.storage.sql.exec<{ id_hash: string }>("SELECT id_hash FROM sessions").toArray();
      expect(rows.some((r) => r.id_hash === id)).toBe(false);
    });
    expect((await get("/api/me", cookie)).status).toBe(200);
    // Signing out needs the page's origin, like every write.
    expect((await send("POST", "/auth/logout", cookie, undefined, "https://evil.test")).status).toBe(403);
    expect((await send("POST", "/auth/logout", cookie)).status).toBe(204);
    expect((await get("/api/me", cookie)).status).toBe(401);
  });

  it("answers 401 without a session", async () => {
    expect((await SELF.fetch(`${BOT}/api/me`)).status).toBe(401);
    expect((await get("/api/me", "__Host-session=nope")).status).toBe(401);
  });
});

describe("what you can see", () => {
  it("lists only servers you own or manage, with whether the bot is in each and a link to add it", async () => {
    const { g, away, user, code } = await world();
    const me = (await (await get("/api/me", await signIn(code, user))).json()) as { user: { username: string }; guilds: { id: string; bot: boolean; invite_url: string }[] };
    expect(me.user.username).toBe(user.user.username);
    expect(me.guilds.map((x) => [x.id, x.bot])).toEqual([[g, true], [away, false]]);
    const invite = new URL(me.guilds[1]!.invite_url);
    expect(invite.searchParams.get("guild_id")).toBe(away);
    expect(invite.searchParams.get("scope")).toBe("bot applications.commands");
  });

  it("refuses a server you only belong to, one you're not in, and one without the bot", async () => {
    const { away, member, user, code } = await world();
    const cookie = await signIn(code, user);
    expect((await get(`/api/guilds/${member}`, cookie)).status).toBe(404);
    expect((await get(`/api/guilds/999999`, cookie)).status).toBe(404);
    expect((await get(`/api/guilds/${away}`, cookie)).status).toBe(409);
  });

  it("gives the Telegram pins connection's URL when the bot has a Telegram bot", async () => {
    const { g, user, code } = await world();
    const view = (await (await get(`/api/guilds/${g}`, await signIn(code, user))).json()) as { telegram_url: string | null };
    expect(view.telegram_url).toBe(`${BOT}/mcp/telegram`);
  });

  it("notices within minutes that you lost Manage Server", async () => {
    const { g, user, code } = await world();
    const cookie = await signIn(code, user);
    expect((await get(`/api/guilds/${g}`, cookie)).status).toBe(200);
    user.guilds[0]!.permissions = "0";
    // Still trusted from cache…
    expect((await get(`/api/guilds/${g}`, cookie)).status).toBe(200);
    // …until it's older than five minutes.
    await runInDurableObject(sessions(env), (_o, st) => st.storage.sql.exec("UPDATE sessions SET guilds_ms = 0"));
    expect((await get(`/api/guilds/${g}`, cookie)).status).toBe(404);
  });
});

describe("configuring agents", () => {
  it("shows the server's templates and public channels, spawns an agent introduced in the chosen one, edits and ends it", async () => {
    const { g, general, user, code } = await world();
    const cookie = await signIn(code, user);
    const view = (await (await get(`/api/guilds/${g}`, cookie)).json()) as { templates: { id: string }[]; channels: { id: string; name: string }[]; agents: unknown[] };
    expect(view.templates.map((t) => t.id)).toEqual(["assistant", "researcher", "scribe", "engineer"]);
    expect(view.channels).toEqual([{ id: general, name: "general" }]);
    expect(view.agents).toEqual([]);

    // A write from another origin, or into a hidden channel, is refused.
    expect((await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "scribe", name: "Quill", channel_id: general }, "https://evil.test")).status).toBe(403);
    expect((await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "scribe", name: "Quill", channel_id: `${g}2` })).status).toBe(400);

    const res = await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "scribe", name: "Quill", channel_id: general, instructions: "Summarize #general every Friday." });
    expect(res.status).toBe(202);
    const live = await until(async () => {
      const v = (await (await get(`/api/guilds/${g}`, cookie)).json()) as { agents: { name: string; state: string; created_by: string; instructions: string | null; channel_id: string }[] };
      return v.agents.find((a) => a.state === "live");
    });
    expect(live).toMatchObject({ name: "Quill", created_by: user.user.username, instructions: "Summarize #general every Friday.", channel_id: general });
    const row = (await guild(env, g).list(g))[0]!;
    const intro = callsTo("POST", `/v1/agents/${row.agent_id}/inbox`)[0]!;
    expect(intro.body.text).toContain("spawned you in #general, with these instructions:\nSummarize #general every Friday.");

    // New instructions reach the agent as a message from whoever changed them.
    expect((await send("PATCH", `/api/guilds/${g}/agents/Quill`, cookie, { instructions: "Also keep a decision log.", avatar_url: "https://cdn.test/q.png" })).status).toBe(200);
    const note = await until(() => callsTo("POST", `/v1/agents/${row.agent_id}/inbox`).find((c) => c.body.request_id?.startsWith("instr:")));
    expect(note.body.text).toContain("changed your instructions for this server. From now on:\nAlso keep a decision log.");
    expect(note.body.from).toBe(`discord/${user.user.username}`);
    expect((await guild(env, g).list(g))[0]!.avatar_url).toBe("https://cdn.test/q.png");
    const shown = async () => ((await (await get(`/api/guilds/${g}`, cookie)).json()) as { agents: { avatar_url: string | null; avatar: string }[] }).agents[0]!;
    expect(await shown()).toMatchObject({ avatar_url: "https://cdn.test/q.png", avatar: "https://cdn.test/q.png" });
    // Cleared: it goes back to the one drawn from its server and name.
    expect((await send("PATCH", `/api/guilds/${g}/agents/Quill`, cookie, { avatar_url: "" })).status).toBe(200);
    expect(await shown()).toMatchObject({ avatar_url: null, avatar: `https://bot.test/avatars/v1/${encodeURIComponent(`${g}/Quill`)}.png` });
    expect((await send("PATCH", `/api/guilds/${g}/agents/Quill`, cookie, { avatar_url: "http://insecure.test/a.png" })).status).toBe(400);

    expect((await send("DELETE", `/api/guilds/${g}/agents/Quill`, cookie)).status).toBe(202);
    await until(() => callsTo("POST", `/v1/agents/${row.agent_id}/stop`)[0]);
    await until(async () => (await guild(env, g).list(g)).length === 0);
  });

  it("shows the problems agents report, once per agent and text, an agent's latest 10 and the latest 50 in all, until someone dismisses one", async () => {
    const { g, general, user, code } = await world();
    const cookie = await signIn(code, user);
    expect((await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "assistant", name: "Pip", channel_id: general })).status).toBe(202);
    const row = await until(async () => (await guild(env, g).list(g)).find((a) => a.state === "live"));
    const report = async (problem: string) => {
      const token = await identity({ sub: row.agent_id, labels: { app: "discord", guild: g, name: "Pip" }, aud: `${BOT}/mcp` });
      const res = await mcp(token, "tools/call", { name: "report_problem", arguments: { problem }, _meta: { "nest/call": `r-${Math.random()}` } });
      return ((await res.json()) as { result: { isError?: boolean; content: { text: string }[] } }).result;
    };
    type Shown = { problems: { id: number; agent: string; text: string; count: number }[] };
    const problems = async () => ((await (await get(`/api/guilds/${g}`, cookie)).json()) as Shown).problems;
    expect(await problems()).toEqual([]);

    expect((await report("The  calendar\nconnection answers 401.")).isError).toBeFalsy();
    await report("The calendar connection answers 401.");
    expect(await problems()).toMatchObject([{ agent: "Pip", text: "The calendar connection answers 401.", count: 2 }]);
    expect((await report("x".repeat(501))).isError).toBe(true);
    // Nothing reaches Discord: it's for the admins, on this page.
    expect(callsTo("POST", /^\/api\/v10\/(webhooks|channels)\//).filter((c) => JSON.stringify(c.body).includes("calendar"))).toEqual([]);

    const [first] = await problems();
    expect((await send("DELETE", `/api/guilds/${g}/problems/${first!.id}`, cookie, undefined, "https://evil.test")).status).toBe(403);
    expect((await send("DELETE", `/api/guilds/${g}/problems/${first!.id}`, cookie)).status).toBe(200);
    expect(await problems()).toEqual([]);
    expect((await send("DELETE", `/api/guilds/${g}/problems/${first!.id}`, cookie)).status).toBe(404);

    for (let i = 0; i < 12; i++) await report(`problem ${i}`);
    let kept = await problems();
    expect(kept).toHaveLength(10);
    expect(kept[0]!.text).toBe("problem 11");
    expect(kept.at(-1)!.text).toBe("problem 2");
    // One agent (or whoever keeps pinging it) can't push the others' reports out; the oldest go past 50 in all.
    await runInDurableObject(guild(env, g), (_o, st) => {
      for (let i = 0; i < 45; i++) st.storage.sql.exec("INSERT INTO problems (agent, text, count, first_ms, last_ms) VALUES (?, 'old', 1, ?, ?)", `Other${i}`, i + 1, i + 1);
    });
    await report("problem 12");
    kept = await problems();
    expect(kept).toHaveLength(50);
    expect(kept.filter((p) => p.agent === "Pip")).toHaveLength(10);
    expect(kept[0]!.text).toBe("problem 12");
    expect(kept.at(-1)!.agent).toBe("Other5");
  });

  it("says why a spawn can't happen", async () => {
    const { g, general, user, code } = await world();
    const cookie = await signIn(code, user);
    const r = await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "assistant", name: "Discordia", channel_id: general });
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/discord/);
  });
});

describe("the page", () => {
  it("is served with a strict content security policy", async () => {
    const res = await SELF.fetch(`${BOT}/g/123`);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});

describe("connections", () => {
  type View = { connections: { entry: string; name: string; kind: string; mode: string; status: string }[]; agents: { name: string; state: string; connections: string[] }[] };
  const view = async (g: string, cookie: string) => (await (await get(`/api/guilds/${g}`, cookie)).json()) as View;

  it("connects an OAuth service as a capability nest keeps the tokens for, sends you to sign in, and shows when it's connected", async () => {
    const { g, user, code } = await world();
    const cookie = await signIn(code, user);
    const res = await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "Linear", url: "https://mcp.linear.test/mcp", kind: "oauth", mode: "approve" });
    expect(res.status).toBe(201);
    const r = (await res.json()) as { entry: string; authorize_url: string };
    expect(r.entry).toMatch(/^c[a-z0-9]{7}$/);
    expect(r.authorize_url).toContain(encodeURIComponent(`discord/${r.entry}`));
    const cap = state.catalog.capabilities.get(`discord/${r.entry}`);
    expect(cap.mcp).toEqual({ url: "https://mcp.linear.test/mcp", auth: { authorize: true }, when_tainted: "approve" });
    expect(cap.prompt).toContain(`Linear (mcp.linear.test)`);
    expect(cap.prompt).toContain(`discord-${r.entry}_*`);
    expect((await view(g, cookie)).connections).toMatchObject([{ entry: r.entry, name: "Linear", kind: "oauth", status: "unauthorized" }]);
    // The person approved it on the service's page; nest holds the tokens now.
    state.nestOAuth.set(`discord/${r.entry}`, "authorized");
    expect((await view(g, cookie)).connections[0]!.status).toBe("authorized");
    // Signing in again starts a new flow.
    const again = await send("POST", `/api/guilds/${g}/connections/${r.entry}/authorize`, cookie);
    expect(((await again.json()) as { authorize_url: string }).authorize_url).toContain("as.test");
  });

  it("changes whether a connection asks before each action: the capability is written again with only that changed", async () => {
    const { g, user, code } = await world();
    const cookie = await signIn(code, user);
    const r = (await (await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "Cal", url: "https://calendarmcp.googleapis.com/mcp/v1", kind: "oauth", mode: "approve", scopes: "a b" })).json()) as { entry: string };
    const before = state.catalog.capabilities.get(`discord/${r.entry}`);
    expect(before.mcp.when_tainted).toBe("approve");
    const res = await send("PATCH", `/api/guilds/${g}/connections/${r.entry}`, cookie, { mode: "allow" });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = state.catalog.capabilities.get(`discord/${r.entry}`);
    expect(after.mcp).toEqual({ ...before.mcp, when_tainted: "allow" });
    expect((await view(g, cookie)).connections[0]).toMatchObject({ entry: r.entry, mode: "allow" });
    expect((await send("PATCH", `/api/guilds/${g}/connections/${r.entry}`, cookie, { mode: "sometimes" })).status).toBe(400);
    expect((await send("PATCH", `/api/guilds/${g}/connections/cnope000`, cookie, { mode: "allow" })).status).toBe(400);
    expect((await send("PATCH", `/api/guilds/${g}/connections/${r.entry}`, cookie, { mode: "approve" }, "https://evil.test")).status).toBe(403);
    expect(state.catalog.capabilities.get(`discord/${r.entry}`).mcp.when_tainted).toBe("allow");
  });

  it("stores an API key as a write-only secret in nest, named by the capability, and never answers it", async () => {
    const { g, user, code } = await world();
    const cookie = await signIn(code, user);
    const key = `key-${Math.random()}`;
    const r = (await (await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "Search", url: "https://mcp.search.test/", kind: "key", key, mode: "allow" })).json()) as { entry: string; authorize_url: null };
    expect(r.authorize_url).toBeNull();
    expect(state.secrets.get(`key-${r.entry}`)).toBe(key);
    expect(state.catalog.capabilities.get(`discord/${r.entry}`).mcp).toEqual({ url: "https://mcp.search.test/", auth: { secret: `key-${r.entry}` }, when_tainted: "allow" });
    const text = await (await get(`/api/guilds/${g}`, cookie)).text();
    expect(text).not.toContain(key);
    expect(JSON.parse(text).connections[0]).toMatchObject({ kind: "key", status: "ready", mode: "allow" });
  });

  it("signs in with a connection's own OAuth client (Google's servers need one): kept as a write-only secret, named beside auth, gone with it", async () => {
    const { g, user, code } = await world();
    const cookie = await signIn(code, user);
    const scopes = "https://www.googleapis.com/auth/calendar.events.readonly, https://www.googleapis.com/auth/calendar.events";
    const res = await send("POST", `/api/guilds/${g}/connections`, cookie, {
      name: "Google Calendar", url: "https://calendarmcp.googleapis.com/mcp/v1", kind: "oauth", mode: "approve", client_id: " 123.apps.googleusercontent.com ", client_secret: "GOCSPX-shh", scopes, authorize_params: { access_type: "offline", prompt: "consent" },
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const r = (await res.json()) as { entry: string };
    expect(JSON.parse(state.secrets.get(`client-${r.entry}`)!)).toEqual({ client_id: "123.apps.googleusercontent.com", client_secret: "GOCSPX-shh", authorize_params: { access_type: "offline", prompt: "consent" } });
    expect(state.catalog.capabilities.get(`discord/${r.entry}`).mcp).toEqual({
      url: "https://calendarmcp.googleapis.com/mcp/v1",
      auth: { authorize: true, scopes: ["https://www.googleapis.com/auth/calendar.events.readonly", "https://www.googleapis.com/auth/calendar.events"] },
      oauth_client: `client-${r.entry}`, when_tainted: "approve",
    });
    const text = await (await get(`/api/guilds/${g}`, cookie)).text();
    expect(text).not.toContain("GOCSPX-shh");
    expect(JSON.parse(text).connections[0]).toMatchObject({ own_client: true, scopes: ["https://www.googleapis.com/auth/calendar.events.readonly", "https://www.googleapis.com/auth/calendar.events"] });
    // A plain OAuth connection names no client and no scopes.
    const plain = (await (await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "Linear", url: "https://mcp.linear.test/mcp", kind: "oauth" })).json()) as { entry: string };
    expect(state.catalog.capabilities.get(`discord/${plain.entry}`).mcp).toEqual({ url: "https://mcp.linear.test/mcp", auth: { authorize: true }, when_tainted: "approve" });
    expect(state.secrets.has(`client-${plain.entry}`)).toBe(false);
    // Removed: the capability, then its client.
    expect((await send("DELETE", `/api/guilds/${g}/connections/${r.entry}`, cookie)).status).toBe(200);
    expect(state.catalog.capabilities.has(`discord/${r.entry}`)).toBe(false);
    expect(state.secrets.has(`client-${r.entry}`)).toBe(false);
  });

  it("connects a service that takes nest's signed identity alone: no auth, no secret, ready at once", async () => {
    const { g, user, code } = await world();
    const cookie = await signIn(code, user);
    const res = await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "nest projects", url: "https://projects-nest.bitcru.sh/mcp/discord", kind: "identity", mode: "approve", key: "ignored", client_id: "ignored" });
    expect(res.status, await res.clone().text()).toBe(201);
    const r = (await res.json()) as { entry: string; authorize_url: string | null };
    expect(r.authorize_url).toBeNull();
    expect(state.catalog.capabilities.get(`discord/${r.entry}`).mcp).toEqual({ url: "https://projects-nest.bitcru.sh/mcp/discord", when_tainted: "approve" });
    expect([...state.secrets.keys()].filter((k) => k.endsWith(r.entry))).toEqual([]);
    expect((await view(g, cookie)).connections).toMatchObject([{ entry: r.entry, kind: "identity", status: "ready" }]);
    expect((await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "X", url: "https://x.test/mcp", kind: "bearer" })).status).toBe(400);
    expect((await send("DELETE", `/api/guilds/${g}/connections/${r.entry}`, cookie)).status).toBe(200);
    expect(state.catalog.capabilities.has(`discord/${r.entry}`)).toBe(false);
  });

  it("refuses an OAuth client that doesn't hold together, and keeps no client when nest refuses the capability", async () => {
    const { g, user, code } = await world();
    const cookie = await signIn(code, user);
    const post = (b: Record<string, unknown>) => send("POST", `/api/guilds/${g}/connections`, cookie, { name: "G", url: "https://calendarmcp.googleapis.com/mcp/v1", kind: "oauth", ...b });
    for (const b of [{ client_id: "id", authorize_params: { redirect_uri: "https://evil.test" } }, { client_id: "id", authorize_params: { prompt: "a\nb" } }, { client_secret: "s" }, { client_id: "has space" }, { client_id: "x".repeat(257) }, { scopes: 'a "quoted"' }, { scopes: Array.from({ length: 33 }, (_, i) => `s${i}`) }]) {
      expect((await post(b)).status, JSON.stringify(b)).toBe(400);
    }
    expect([...state.secrets.keys()].filter((k) => k.startsWith("client-"))).toEqual([]);
    state.refuseCapabilities = true;
    try {
      expect((await post({ client_id: "id", client_secret: "s" })).status).toBe(400);
    } finally {
      state.refuseCapabilities = false;
    }
    expect([...state.secrets.keys()].filter((k) => k.startsWith("client-"))).toEqual([]);
  });

  it("refuses a URL that isn't https, a key connection without its key, and a write from another origin", async () => {
    const { g, user, code } = await world();
    const cookie = await signIn(code, user);
    expect((await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "X", url: "http://mcp.x.test/", kind: "oauth" })).status).toBe(400);
    expect((await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "X", url: "https://mcp.x.test/", kind: "key" })).status).toBe(400);
    expect((await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "X", url: "https://mcp.x.test/", kind: "oauth" }, "https://evil.test")).status).toBe(403);
    expect(state.catalog.capabilities.size === 0 || [...state.catalog.capabilities.values()].every((c) => c.mcp?.url !== "http://mcp.x.test/")).toBe(true);
  });

  it("gives agents spawned afterwards the server's connections through a template of the server's own", async () => {
    const { g, general, user, code } = await world();
    const cookie = await signIn(code, user);
    const r = (await (await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "Linear", url: "https://mcp.linear.test/mcp", kind: "oauth" })).json()) as { entry: string };
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "scribe", name: "Quill", channel_id: general });
    const live = await until(async () => (await view(g, cookie)).agents.find((a) => a.state === "live"));
    expect(live.connections).toEqual([r.entry]);
    const create = callsTo("POST", "/v1/agents").find((c) => c.body.labels.guild === g)!;
    expect(create.body.template).toBe(`discord/g${g}-scribe`);
    expect(state.catalog.templates.get(`discord/g${g}-scribe`).capabilities).toEqual(["nest", "timers", "discord/discord", "discord/server", "discord/agents", `discord/${r.entry}`]);
  });

  it("removes a connection: the server's templates first (nest refuses to delete a capability one lists), then the capability and its key", async () => {
    const { g, general, user, code } = await world();
    const cookie = await signIn(code, user);
    const r = (await (await send("POST", `/api/guilds/${g}/connections`, cookie, { name: "Search", url: "https://mcp.search.test/", kind: "key", key: "k", mode: "allow" })).json()) as { entry: string };
    await send("POST", `/api/guilds/${g}/agents`, cookie, { template: "assistant", name: "Ada", channel_id: general });
    await until(async () => (await view(g, cookie)).agents.find((a) => a.state === "live"));
    const res = await send("DELETE", `/api/guilds/${g}/connections/${r.entry}`, cookie);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(state.catalog.capabilities.has(`discord/${r.entry}`)).toBe(false);
    expect(state.secrets.has(`key-${r.entry}`)).toBe(false);
    for (const [name, tpl] of state.catalog.templates) if (name.startsWith(`discord/g${g}-`)) expect(tpl.capabilities).not.toContain(`discord/${r.entry}`);
    expect((await view(g, cookie)).connections).toEqual([]);
  });
});
