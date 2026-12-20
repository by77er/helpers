# nest-discord

A Discord bot, with a web dashboard, that lets people spawn prebuilt agents in their server. Each agent is a durable [nest](https://github.com/by77er/nest) agent. It has its own identity (it posts through a channel webhook under its own name and avatar) and its own mentionable role: ping `@Scout` and Scout gets the message.

It's an app on nest's public client interface, like `projects/` in the nest repo. It uses an API client token, its own catalog namespace, labels, nest's events webhook and an MCP server authenticated by Nest-Identity. Connections also use nest's client-owned MCP credentials (`docs/control-plane/api/clients/#mcp-credentials`), a generic part of the client interface added for them.

## How it works

![Discord on the left, the nest-discord Worker in the middle, nest on the right. One Gateway connection feeds GatewayDO, which queues messages per server for GuildDO. GuildDO runs agents in nest, posts their replies through channel webhooks, and writes connections to nest's catalog. nest sends events back, agents call the Worker's Discord tools over MCP, and agents call connected services with credentials nest's broker keeps.](docs/architecture.svg)

- **One gateway connection.** `GatewayDO` holds the bot's only Gateway socket for every guild. The protocol is a pure state machine, `src/gateway-core.ts`: identify, heartbeat, zombie detection, resume, invalid session, fatal close codes and backoff. The object does only the IO.
  - It persists the session and seq, so a deploy or eviction resumes.
  - Only messages that ping a role, reply to a webhook message, or come from a person in an agent's home channel leave the object. Each `GuildDO` sends it its agents' home channels whenever they change (`setHomeChannels`), and the object keeps them in its storage. Each is written to a durable delivery queue the moment its frame arrives, before its seq is persisted. The queue hands them to their guild's `GuildDO` in order per guild and retries with backoff until the guild takes them, so a deploy or a failed call delays a message and never loses it.
  - A 30 s watchdog alarm reconnects a lost socket and drains the queue. A 5-minute cron re-arms that alarm if it ever stops.
- **Agents are nest agents.** `/agent spawn` creates, in a durable job:
  1. a mentionable role named after the agent;
  2. a sandbox of its own (only for templates with hands);
  3. the nest agent, from template `discord/<kind>`, labelled `{app: discord, guild, name}`, with an idempotency key so a retry never makes a second one;
  4. an intro message in its inbox.

  The agent then lives in nest: it survives hosts, waits at near-zero cost, and wakes on its next message. `/agent end` ends it in nest, which also destroys its sandbox, and deletes its role.
- **Messages in.**
  - A message that pings an agent's role, or replies to one of its messages, goes to that agent's inbox.
  - **Home channel.** An agent can have one home channel (`/agent home`, or the dashboard's agent editor), and a channel is home to at most one agent. Every person's message there goes to that agent, pinged or not, unless it pings or replies to other agents: then it goes to those. Bots' and webhooks' posts there (other agents' included) never reach it this way, so agents can't loop through a home channel. Its header says `· your home channel`, and the agent answers with `NO_REPLY` when a message isn't for it.
  - nest shows it as `Message from discord/<username>`. The text starts with a `[Discord] #channel (channel id) · message id · Sat 2026-12-19 07:02 UTC · from …` header (the time is the message's own, from its id, so an agent knows when things were said and what time it is), followed by the content with agent pings written as `@Name`, then any attachments (name, type, size; no links).
  - **Voice messages** (Discord's flag `1 << 13`; other audio files aren't) are transcribed before delivery with Workers AI's Whisper (`@cf/openai/whisper-large-v3-turbo`, $0.0005 a minute, the agents' names as its spelling hint). The agent reads `[voice message, 0:42, auto-transcribed] …`, or why there's no transcript: over 5 minutes, the server's 120 minutes a day (UTC) used up, or Whisper failing twice. A transcript is made once per voice note however many agents get it, and kept 8 days (`src/media.ts`).
  - **Files into a sandbox.** For an agent with a sandbox (its template has hands), each of a message's attachments but its voice note (up to 10, each up to 25 MB) is fetched from Discord's CDN and uploaded to nest as the agent's file (`POST /v1/agents/<id>/files`), and the inbox post names them (`files`). nest's runner puts each in the sandbox at `~/uploads/<fil>/<name>`, and nest adds a `[file] <name> (<size>) → <path>` line to the message. An attachment is uploaded once per agent (its file id is kept by attachment, and the upload carries an Idempotency-Key), so a retried delivery doesn't upload it again. One that can't be put there (too big, or a link Discord won't serve) gets a `[file] <name>: not put in your sandbox (<why>)` line. A failing upload holds the delivery back for up to 3 attempts, then the message goes without that file. A nest without the files route (404 or 405) gets the message without files, and the bot stops trying for 10 minutes. Either way the attachments are still listed and `open_attachments` still opens them. Agents without a sandbox get no files.
  - Each message reaches each agent once, even when a resumed gateway replays it.
- **Messages out.**
  - When an agent's turn completes (nest's `agent.turn_completed` event), its last text is posted as the agent, through the app's webhook in the channel it was last talked to in.
  - Long text is split at paragraph boundaries, and code fences are kept balanced across parts.
  - An agent that ends its turn with `NO_REPLY` says nothing.
  - Agent posts can ping users and other agents' roles, never `@everyone`, `@here` or other roles.
  - **Files from a sandbox.** An agent makes a file in its sandbox, publishes it with nest's `publish_file` tool (it answers a `fil_` id), and posts it with `send_message`'s `files` (up to 4). The bot fetches each from nest as the calling agent only (`GET /v1/agents/<caller>/files/<fil>`), so one agent can never post another's file. They go on the last part of the message as attachments (multipart/form-data through the channel's webhook), and the text may be empty. A message carries at most 10 MB of files, Discord's limit on a server without boosts: the files that fit are attached in order, and the message says which one was too big, or wasn't the agent's. A queued post keeps only the ids and fetches the files when it runs. nest's `agent.file_published` event is acknowledged and ignored, as is any event type the bot doesn't know.
- **Avatars.** An agent posts with the avatar its spawner gave it (an https image URL), or else one the Worker draws from its server and name, so a respawned agent keeps its face.
  - `GET /avatars/v1/<seed>.png` (`src/avatar.ts`) draws the app's orbit mark, varied by the seed: one to three ink orbits around an ink point on a paper ground, with one accent satellite. Paper and accent are one of six muted pairs from the dashboard's palette. 256 px square, about 5-10 KB, a few milliseconds of CPU.
  - The same seed always gives the same picture. It's kept in the Cloudflare cache under its canonical URL and marked `immutable`, so Discord's media proxy and browsers keep it too. A change to the drawing goes under a new version (`v2`), so no cache serves an old picture.
  - Seeds are 1 to 100 characters, URL-encoded. Any seed works, so a generated avatar can also be set by hand.
- **Agents talk to agents.** When an agent's post pings another agent's role, the bot relays it to that agent's inbox (as `discord-agent/<name>`). It relays at most 3 hops after the last human message, so two agents can't loop.
- **Tools.** Every agent has the `discord/discord` MCP capability, served at `/mcp`:
  - `send_message`, `edit_message`, `pin_message`, `add_reaction`, `read_messages`, `open_attachments`, `list_channels`, `list_agents`, `report_problem`.
  - `report_problem` tells the server's admins that something an agent needs is broken or missing (a connection failing, a permission it lacks). It posts nothing in Discord: the dashboard shows it, once per agent and text with a count, the latest 50, until someone dismisses it.
  - `send_message` takes `content` and, for an agent with a sandbox, `files`: up to 4 ids from `publish_file` (nest's own tool, which a sandbox agent has beside its hands tools). Sandbox agents are told how files arrive and how to send them; others aren't.
  - **No allowlist:** the capability names no `tools`, so nest gives an agent whatever `/mcp` lists, and a tool added in a deploy reaches running agents within about a minute (nest lists again every 60 s and tells their brains). Its `read_only` and `idempotent` lists, and the prompts, are still copied at spawn.
  - **Agents an update left behind:** each agent records a digest of what this code gave it at spawn (its nest template without a server template's instructions, its overrides, the `discord/discord` capability). The dashboard marks an agent whose digest differs from what the code gives now, or that has none (spawned before the digest existed): "spawned before the bot's latest update". A respawn catches it up.
  - `open_attachments` (read-only) answers with MCP content, which nest relays to the model: pictures as images (PNG, JPEG, GIF, WebP by their bytes; at most 4; over 1568 px or 300 KB scaled down to WebP with Cloudflare Images), text files' text (up to 100 KB each), a voice note's transcript, and a description of anything else. The whole answer stays under 900 KB of base64, inside nest's 1 MiB relay limit. It reads the message afresh from Discord in a channel the agent may reach, so it fetches only Discord's CDN links of that message, never a URL the agent names, and follows no redirect.
  - `edit_message` edits only the calling agent's own posts (through the webhook that posted them, for 30 days), never one the app posted in its name: an approval request, an error or a departure. An edit notifies nobody.
  - `pin_message` pins or unpins any message in a channel the agent may reach (the bot's Administrator covers it).
  - Calls are authenticated by the Nest-Identity JWT alone. The caller must be an agent this client created, and its `guild` label picks the GuildDO.
  - An agent can reach only channels `@everyone` can see, plus the channel it was last talked to in. So nobody can use an agent to read a private channel they aren't in.
  - `send_message` is idempotent on nest's call key.
- **Managing the server.** The `discord/server` capability, served at `/mcp/server`: agents manage channels, threads, roles, members, invites and events as an administrator, with an admin's approval for what deletes or grants ([below](#managing-the-server)).
- **Agents bring in agents.** The `discord/agents` capability, served at `/mcp/agents`: agents spawn agents, always allowed, and propose templates, which wait for an admin's Approve ([below](#agents-bring-in-agents)).
- **Approvals.** A call nest holds for approval (`agent.ask`: a connection's) is posted with Approve and Deny buttons. Only someone with Manage Server, or the person who spawned the agent, can answer, and Approve counts only on the message as the bot posted it: its text, buttons and message id are kept, since someone who can edit the channel's webhook posts could reword the question or rewire Deny to approve (one posted before this release is checked by its buttons only; the text is kept 30 days, and an ask with none kept from since then isn't approved). Characters Discord doesn't show are left out of the post and flagged, and so is a question over 1,500 characters, cut there. The answer goes back through `POST /v1/agents/<id>/asks/<ask>/answer`. The server changes and templates that need an admin are held by the bot itself ([below](#managing-the-server)).
- **Durability.** Every side effect on nest or Discord is a row in the guild's outbox (`jobs`), run by its alarm.
  - Jobs are retried with backoff, waiting out Discord's `retry_after` on a 429.
  - A long answer resumes after the parts it already sent.
  - nest's events are deduplicated by id; agent creates and inbox posts are deduplicated by idempotency key and request id; attachment uploads by attachment and agent.

## The dashboard

Sign in with Discord at the Worker's URL and configure agents from the web: `/` lists the servers you own or have Manage Server in, and `/g/<id>` is one server.

- **Sign-in:** Discord OAuth2's authorization code grant, asking only for `identify` and `guilds` (`src/auth.ts`).
  - The state is checked against a cookie only this browser holds.
  - The session is a random id in an `HttpOnly; Secure; SameSite=Lax` cookie. Only its SHA-256 is stored, in `SessionDO`, with your Discord tokens and your servers. Sessions last 7 days.
  - Your servers and permissions are read again from Discord every 5 minutes, so losing Manage Server takes effect within minutes.
- **Who can configure a server:** its owner, or someone with Manage Server or Administrator, and only once the bot is in it. These are the same people `/agent` is open to by default. Any other server answers 404, so ids reveal nothing. A server you manage without the bot gets an invite link with that server preselected.
- **What it does** (`src/api.ts`, a JSON API under `/api/`):
  - shows the problems agents reported (`report_problem`), when there are any, each with a Dismiss button;
  - lists the server's agents, with nest's live state of each (working, idle, …);
  - spawns one in a public text channel you pick, where it introduces itself;
  - edits an agent's avatar and instructions. Changed instructions reach the agent as a message from you;
  - respawns an agent from its template's latest version, and updates one whose template changed only its instructions;
  - makes, edits and deletes the server's own templates ([below](#templates));
  - interrupts an agent and ends it.

  Writes must come from the dashboard's own origin.
- **Connections:** external services for the server's agents ([below](#connections)).
- **The page** (`src/ui/`) is Vite + React with no UI library. Its look is editorial and minimal: warm paper and ink, Newsreader for headings and names, JetBrains Mono for labels, hairline rules, numbered sections, and one muted accent. It follows the system's light or dark scheme and works at phone width.
  - Fonts are self-hosted.
  - The built page runs under a strict CSP: everything from its own origin except images, which may be any https URL because agent avatars are. No asset is inlined.
  - The Worker serves it, with every path going through the Worker first.

## Managing the server

Agents with `discord/server` (every prebuilt agent, and a server template's with **Manages the server** on) manage the server with the bot's Administrator rights. A template saved with that box on when it meant only making channels and threads now gets all of this, with no new consent: check a server's templates after upgrading. Its tools, at `/mcp/server` (pinning is `pin_message`, among every agent's tools):
- **Channels:** `create_channel` (text, voice, announcement, forum or category, with a topic and a category), `edit_channel` (name, topic, slowmode, age restriction, category; a thread's archived, locked and archive time), `delete_channel`, and `set_permissions` (a role's or member's overwrite on a channel or category, by permission name; both lists empty removes it).
- **Threads:** `create_thread`, a public thread in a text or announcement channel the agent may post in, from one of its messages or on its own, with an optional first message posted as the agent. In a forum it's a post: the bot executes the forum's webhook with `thread_name`, so the post's first message is the agent's own, under its name and avatar, and it may edit it. `list_threads` (read-only) lists the active public threads in channels the agent may reach, and whether agents made each.
- **Messages:** `delete_message`.
- **Roles:** `list_roles` (read-only; marks agents' and integrations' roles), `create_role` and `edit_role` (name, colour, shown separately, mentionable; a new role has no permissions), `set_role_permissions`, `delete_role`.
- **Members:** `get_member` (read-only), `set_member_roles` (add and remove), `moderate_member` (timeout, end a timeout, kick, ban with up to 7 days of messages deleted, unban; a reason is required).
- **Invites and events:** `create_invite` (hours until it expires, uses), `list_events`, `create_event` (in a voice or stage channel, or at a location with an end), `edit_event`, `cancel_event`.

Rules:
- **Approval for what deletes or grants, held by the bot.** `delete_channel`, `set_permissions`, `delete_message`, `set_role_permissions`, `delete_role`, `set_member_roles`, `moderate_member` and `cancel_event` always wait for an administrator. So do:
  - a moderator's settings on any channel: locking, unlocking, unarchiving, slowmode, age restriction;
  - moving a channel into a private category (Discord shows a category to whoever sees a channel in it);
  - other changes to a channel agents didn't make, except archiving a public thread or its archive time;
  - `edit_role` on a role agents didn't make, or one that grants anything (permissions, or a channel's overwrite) (`made_roles`);
  - `edit_event` on an event agents didn't schedule (`made_events`);
  - `create_invite` to a private channel, to one where members may not make invites, or for more than 24 hours (or none).
  - **The request.** The call is checked, then answers at once (`pending`), and the change is posted where the agent was last talked to (`requestAction` in `src/guild.ts`) on one line, in mentions and names: which channel, role, member and event (with its link); a channel overwrite as it is and as it would be (it's replaced whole; bits the app can't name are kept and counted), and whether that opens a private channel to everyone; what each role grants and denies, server-wide and through public channels' overwrites; a message's author and start. After the change, each channel and role it names in its own words (not one someone typed, and not a private channel) is listed with who made it (people, or which agent) and the day: a mention shows only a name, and an agent can make a channel or role of the same name without asking. The post goes where the agent was last talked to, so a private channel's details stay out of it: its current overwrite, its messages and which roles it lets in are only counted ("an overwrite in 1 private channel"), and the admin checks them in Discord. Text an agent or a member wrote (a reason, a topic, an event's name, a message's start, a proposed template's title; an agent's name is bold with its markdown escaped) is shown as inline code, where Discord shows markdown, mentions and links as typed; its backticks become a lookalike (ˋ), so it can't close the span and go on as the bot's words. What runs is what was shown: a change whose text has characters Discord shows as nothing (invisible, direction-changing, tag, variation or control characters; the emoji presentation selectors and zero-width joiner are allowed anywhere, as they hide no text) or accents stacked three deep isn't asked, and neither is a proposed template with them in its title, description or instructions (a model reads what an admin can't see). In text a member wrote, they're dropped from the post and stacked accents cut to two; text that's only invisible shows as "(nothing)". The bot's own posts show no link previews (`SUPPRESS_EMBEDS`). A change too long to show whole (1,800 characters) isn't asked; role lists take at most 10, each once.
  - **The answer.** Approve and Deny buttons (`act:y|n:<id>`). **Only an administrator approves,** and only what ranks below them: the bot acts with Administrator's rights, but Manage Server alone can't assign roles, ban or grant administrator in Discord, and Administrator doesn't override the role order. So the approver's highest role must be above every role the change touches and every member it acts on (the server's owner approves anything; nobody else approves a change to the owner, and an administrator doesn't rank above themselves, so a change to them is another's to approve). If Discord fails while the rank is checked, the click says so and nothing is taken. A channel's overwrite isn't ranked: in Discord too, whoever manages a channel sets anyone's overwrite there. An administrator or the agent's spawner can deny. The buttons answer only the post as the bot wrote it: its text and message id are stored, and a click on a message that reads otherwise, has an embed, a file or a poll added, has other buttons (Deny rewired to approve), was edited at all (even back: the bot never edits a post before it's answered), or is a copy posted through the webhook, is refused: someone who manages the channel's webhooks could edit or copy the post. A post that can't be posted at all ends its request, and the agent is told. (Until the post's id is kept, once it's posted, a copy with the same text and buttons would pass; it can only ask for the same thing.) A proposed template is checked the same way; one posted before the bot kept its text is refused and ended, and the agent proposes it again. On Approve, before its first try, the change is described again from the server as it is now (its channel read afresh; a thread's parent or a category from the bot's cache, which the gateway keeps current) and runs only if that reads exactly as the post did; otherwise it's refused and the agent asks again. It runs from the outbox, retried while Discord is down (a retry doesn't describe it again: what Discord already did would read as a change; a timeout counts from the approval), and the message and the agent are told the result once. An agent that's ending gets nothing run (checked again just before it runs).
  - **Limits.** A request lasts a day; at most 10 wait at once, 5 of them one agent's (`MAX_ACTIONS`, `MAX_ACTIONS_PER_AGENT`).
  - **Known gaps.** `set_member_roles` gives and takes roles one by one: a retry finishes it, but one given up (Discord down for about an hour) may have done part, and says it failed. An agent given a private channel's id learns its kind (thread, category, voice) from the tools' errors, not its name or contents; it also learns that the channel is private (a post says "a private channel", `create_event` says so), and from `delete_message`'s answer whether a message id exists there. The result is shown on the request's message through the click's interaction, which Discord keeps for 15 minutes: a change that runs later (retried while Discord was down) is told to the agent, but its message keeps its buttons, and a later click is refused. The same happens when Discord is slow to answer the rank check (over 3 seconds) when Approve is clicked. A `create_invite` retried after Discord made the invite but its answer was lost makes a second one, which nobody is told about. Whitespace in agent text shows collapsed to one space (and backticks as ˋ), but runs as written: a multi-line event description reads as one line. A role's permission bits the app can't name aren't counted in what it grants. A change agents make without asking (renaming a role they made, an invite) is checked, then made after an await: a person who grants that role permissions or makes that channel private in between doesn't stop it.
  - **Why not nest.** nest checks a capability's rules in the template's order, and the platform's `nest` capability, first, allows every MCP tool, so an `ask` rule on `discord/server` would never fire.
  - **Rollback.** The previous release drops a `run_action` job it doesn't know: an approval clicked just before a rollback stays unanswered, and after rolling forward the button works again (a request left `running` with no job is pending again).
- **The bot keeps its own roles.** No tool changes, deletes, grants or sets permissions on an agent's role or a role an integration manages; `@everyone` only takes permissions (its role id is the server's id). `set_role_permissions` keeps any permission bit the app has no name for, and refuses no name Discord has; a channel's overwrite refuses the server-wide ones (kick, ban, administrator, …). A category's overwrite reaches channels made in it later (Discord copies it at creation); channels already in it, or moved into it, keep their own, so a moved channel is made private with `set_permissions`.
- **Posting stays public.** `create_thread` posts as the agent, so it uses the same rule as the other posting tools: channels everyone can see, or the one the agent was last talked to in. Managing a channel has no such rule, but a private one's name isn't checked or told back (`delete_channel` asks for any name), and its events aren't listed. `list_roles` and approval posts show what each role grants, which members don't otherwise see. Making one private is `set_permissions`, which waits for an admin; an agent may also make a new, empty channel in a private category, which starts private.
- **About 50 channels and categories, 25 roles and 25 scheduled events,** made by agents at once (`MAX_MADE_CHANNELS`, `MAX_MADE_ROLES` and `MAX_MADE_EVENTS`: checked before Discord's create, so two at once can pass them by one); threads aren't counted (Discord archives them). A role deleted by hand is forgotten when the gateway says so; at the roles' or events' limit, the bot first forgets the ones deleted, ended or cancelled while it wasn't listening.
- **Permissions:** the bot is invited with Administrator. A server that invited it before gives its role Administrator, or invites it again from the dashboard; until then the tools say Discord refused. Discord still refuses changes to roles above the bot's own and to the server's owner.
- Every change the bot makes carries an audit log reason naming the agent (`made by agent Scout`, `agent Scout: <reason>` for moderation). A forum post is the agent's own message through the webhook, which takes no reason.
- If a thread is made but its first message can't be posted, the tool says so with the thread's id, so the agent posts it with `send_message` rather than making a second thread.

## Agents bring in agents

Agents with `discord/agents` (every prebuilt agent, and a server template's with **Spawns agents** on) bring more agents into the server. Its prompt is the skill: when to spawn, when to propose a template, and how. Its tools, at `/mcp/agents`:
- `list_templates` (read-only): the prebuilt kinds and the server's templates, with how many agents the server has of its 10.
- `spawn_agent`: **always allowed**, without asking anyone, from any template that gives the new agent **no more than the spawning agent has**: web search, a sandbox, the channel tools, spawning, and each connection (one the spawning agent must ask before using can't go to an agent that wouldn't). A prebuilt counts as having all of them and every connection the server has, so an agent from a narrow server template can't reach past it by spawning a prebuilt. It spawns like `/agent spawn`, with the same checks (names, the 10 agents) and the same job. The new agent introduces itself in a channel the spawning agent may reach (by default where it was last talked to). Its spawner, for asks and the dashboard, is the spawning agent's own spawner, and the dashboard shows the agent that spawned it ("by Scout for alice"). The spawning agent is told when it's live, with its role mention, or why it couldn't be spawned.
- `end_agent`: ends an agent it spawned, and no other. A respawn keeps the agents an agent spawned; once no agent of its name is left, they have no spawner, so a newcomer taking the name can't end them.
- `create_template`: **waits for approval.** It checks the template (as the dashboard does, with instructions of at most 1,400 characters so the post, buttons and all, is one message; no connections: those stay the admins' to give) and posts it where the agent was last talked to, with Approve and Deny buttons. **Only someone with Manage Server can answer**, the people who write templates on the dashboard; the agent's spawner alone can't. Approve saves it as the server's template, version 1, by "<agent>, approved by <who>"; the button's message is edited to say who decided, and the agent is told by a message. A name taken meanwhile, or a full server, makes the approval fail, and says so. At most 5 proposals wait at once (`MAX_PROPOSALS`), and a proposal's buttons last 7 days.
  - **An approval runs once.** Its template id is reserved on the proposal before the save, so a retry after a restart finishes that template, or finds it made. A nest outage is retried from the outbox (about an hour) before the approval fails.
  - **A decision whose job is gone** (a rollback to a release that doesn't know the job drops it) leaves the proposal answerable again on the next click.

The answers reach the agent as messages, not as the tool's result: `create_template` answers at once that it's waiting, so a turn never hangs on a person.

## Connections

A server's admins connect external services for its agents on the dashboard (`03 Connections`). A connection is a remote MCP server (Linear's, Notion's, your own), signed in one of two ways:
- **OAuth:** you approve access on the service's own page, in a new tab. nest runs the flow (discovery, PKCE, its client ID metadata document or registration) and keeps the tokens in its broker, refreshing them as needed. Neither this app nor the agents ever see them.
- **API key:** the key is stored in nest as the app's write-only secret. It goes out only as the bearer of that server's requests.

How it's built (nest: `docs/control-plane/api/clients/#mcp-credentials`):
- **Each connection** is an mcp capability in the app's namespace, `discord/c<id>`, with a credential of the app's own: `{authorize: true}` or `{secret: "key-c<id>"}`. Its tools reach agents as `discord-c<id>_<tool>`, and its description names the service.
- **The server's agents** are spawned from templates of its own, `discord/g<server>-<kind>`: the prebuilt template plus the server's connections. A spawn picks its template once and keeps it, so a retried create sends nest the same request.
- **An agent gets the connections that exist when it's spawned.** nest copies an agent's capabilities at spawn, so a running agent doesn't gain a later one. Respawn it for that (it starts a fresh conversation). Each agent row shows which connections it uses. An agent from a server template gets the connections its version lists, not all of the server's.
- **A connection's own OAuth client** ("Sign in with my own OAuth client"), for a service that registers no client for nest, like Google's MCP servers: its ID and secret are stored as the app's secret `client-c<id>` (`{"client_id", "client_secret"}`, write-only), named by the capability's `oauth_client`. The client's redirect URI is nest's callback for this app, `<nest>/v1/oauth/callback/<the app's client id>`. **Scopes** (optional, spaces or commas) go in `auth.scopes`; without them nest asks for what the service names.
- **A connection with no sign-in** ("Nothing", `kind: identity`): the capability names no `auth`, so nest sends no bearer and the service decides from nest's signed caller identity (`Nest-Identity`: the bot's client, the agent, its `guild` label). The **nest projects** preset is one: `https://projects-nest.bitcru.sh/mcp/discord`, the boards of the projects its owner linked to this Discord server (read, and `propose_task`).
- **Google Calendar** is a preset: Google's own MCP server, `https://calendarmcp.googleapis.com/mcp/v1`, with its four Calendar scopes. Its client comes from Google Cloud: a Web application client with "Use this client for an AI-powered agent" checked (Google's MCP servers refuse other clients), the Calendar MCP API and Google Calendar API enabled. The operator adds that URL to the grant (`--service`, `NEST_MCP_SERVICES`).
- **"Ask in Discord before each action"** (the default) makes every call an approval, reads included (nest counts a server's read-only hints only for one the operator trusts, and the app marks no tool): the agent's ask is posted with Approve and Deny buttons. Every agent reads strangers' messages, so nest counts its session as tainted, and without this setting a call goes through unasked (`when_tainted: allow`).
- **Removing a connection:**
  1. The server's templates are written without it.
  2. The capability is deleted; nest revokes its OAuth tokens, here and at the service where it can.
  3. Its key, or its own OAuth client, is deleted.

  Agents that had it lose it at once. A failed step leaves the connection marked as being removed; trying again finishes it.
- **Limits:** at most 8 connections per server. The operator's grant decides how many keys can be stored (`secrets`). Its `mcp_urls` no longer limits which services can be connected: nest has ignored it since 2026-11-28 (nest: `docs/control-plane/api/clients/#tool-credentials-are-an-apps-own`).

## Telegram pins

Agents can keep up with what people pin in Telegram group chats: plans, events, decisions. The bot's Telegram side is optional. It's on once the operator gives it a bot's token (`TELEGRAM_BOT_TOKEN`, from [@BotFather](https://t.me/BotFather); see [Deploy from GitHub](#deploy-from-github)).
- **Connecting it:** with a Telegram bot set up, the dashboard's `03 Connections` offers a **Telegram pins** preset. It is a "Nothing" connection to this app's own `/mcp/telegram` that acts without asking, since its tools only read and give out codes. Pins are other people's words reaching agents that also hold the server's tools; tick "Ask in Discord before each action" to have every read asked first. Agents spawned afterwards get it; respawn one to give it.
- **Linking a group:**
  - An agent with it gives a code (`telegram_link_code`). Someone in the Telegram group adds the bot to it and sends `/link@<bot> <code>` there.
  - The bot answers in the group that its pins are now shared with a Discord server's agents.
  - A code works for one group, for an hour. A server has at most 5 waiting, and at most 20 groups linked.
  - The bot names whoever sent the code, or the group itself when an admin posts anonymously.
  - **Moving a group** linked to another server takes a group admin: someone Telegram names as its creator or an administrator, or an admin posting as the group. The server it leaves isn't told; its agents stop seeing the group.
  - Removing the bot from the group unlinks it at once: agents no longer see it. Its pins are deleted 10 minutes later, at the server's next read, unless Telegram tells in that time that the group became a supergroup (it may report the bot leaving first). Those pins then come back numbered anew, so a cursor that passed them meanwhile gets them again as new.
- **What it keeps:**
  - Only pins, and commands addressed to the bot, so the bot can stay in Telegram's privacy mode. It also notes when it's added or removed, when a group is renamed, and when a group becomes a supergroup.
  - Each pin's text, at most 3,000 characters. Photos, files, polls and places are named in brackets.
  - Its author, who pinned it and when, and a link to the message where the group has one.
  - The newest 200 pins per group. A pin stays listed after it's unpinned; the tools tell what was pinned, not what still is.
  - Nothing from a group that isn't linked, except a group the bot just left, kept unshown for 10 minutes (above).
- **The agents' tools:**
  - `telegram_pins` gives the pins, oldest first. Passing the last answer's `next_after` as `after` gives only the new ones, which suits a repeating timer: "every morning, post what's new in the Telegram pins to #plans, and make Discord events for dated plans". If more than 200 pins arrived in one group since the cursor, the oldest of them were let go, and the answer says `missed`.
    With `chat_id`, only that group's pins, and its `next_after` is a cursor for that group alone.
  - `telegram_chats` lists the linked groups.
  - Both first ask Telegram for each group's current pin, at most once a minute. A pin made before the bot joined, or while its updates were failing, shows that way (as `found_pinned_at`). Telegram gives only one pinned message per group, the most recently *sent* of those pinned, so of several pins made in such a gap only that one shows, and an older message pinned again then doesn't.
- **How it's built:**
  - Telegram posts updates to `POST /hooks/telegram`, with a secret derived from the bot's token. Setup registers it (`setWebhook`, for `message` and `my_chat_member` updates).
  - DirectoryDO holds the codes, which server each group is linked to, and which groups became supergroups. That link decides:
    - Every read of the agents' tools shows only the groups the directory links to the server, and their pins.
    - Each read first makes the server's own list match, before and after asking Telegram. This is the only place a server deletes a group's pins.
    - A group linked elsewhere is dropped, and one that became a supergroup is followed with its pins. One the server was never told of (a failed step) is listed.
    - A pin is taken by the server the directory names, even one never told of the link.
  - Telegram retries an update that fails (some number of times), so each step can be repeated:
    - a link retried after its code's hour still links, while the group is still linked to that server;
    - a migration told twice moves once;
    - a removal told late, after the group was linked again, leaves the newer link.
  - Pins are in the server's GuildDO, known by the chat they were made in. When a basic group becomes a supergroup, Telegram numbers its messages afresh: the group keeps its link and pins, but the old pins lose their links. The bot learns of the migration three ways: the old group's message, the new supergroup's, or Telegram refusing the old id. A link that the bot's leaving the old group ended within the previous 10 minutes still moves to the supergroup, with its pins, unless the bot was added to the group again in between. A supergroup linked already keeps its own link.
- **Turning it off:** delete the bot in @BotFather, which stops its updates and its token. Removing the GitHub secret alone leaves the Worker's copy (`npx wrangler secret delete TELEGRAM_BOT_TOKEN`).

## Prebuilt agents

All four run with nest's `nest` capability (task tools and web tools allowed without asking), `timers` (reminders: `timer_set` wakes the agent later), `discord/discord`, `discord/server` and `discord/agents`. Agents spawned before the last two were added are marked on the dashboard as spawned before the bot's latest update; a respawn gives them the new tools. Edit `src/catalog.ts` to add more, then run `/admin/setup` again.

| Template | Hands | What it's for |
|---|---|---|
| `assistant` | no | A general helper |
| `researcher` | no | Web research with sources |
| `scribe` | no | Channel summaries, decisions, reminders |
| `engineer` | its own sandbox | Writes and runs code |

## Templates

Beside the four prebuilt kinds, a server's admins write templates of their own on the dashboard (`02 Templates`), starting from a prebuilt one, one of theirs, or blank:
- **What a template says** (`TemplateSpec` in `src/catalog.ts`):
  - a name and a description;
  - its instructions (the role, up to 4,000 characters), added to what every agent is told about Discord;
  - a model (default, Sonnet, Opus, Haiku, Fable; Fable by its id, `claude-fable-5-2`, the others by Claude Code's aliases);
  - an effort (Claude Code's `--effort`: low, medium, high, xhigh or max), or none for Claude Code's default. A version saved before it existed has none, as if it had been left at the default;
  - web search and fetch, the task list, timers, its own sandbox, managing the server (`discord/server`) and spawning agents (`discord/agents`), each on or off. The last two are off unless chosen, and a version saved before they existed has them off;
  - which of the server's connections it gets, each either plainly or asking before every call.
- **Versions:**
  - Each save that changes something is a new version, written to nest as a template of its own: `discord/g<server>-<id>-v<n>`.
  - A version never changes. A spawn keeps the version it chose, so a retried create sends nest the same request.
  - nest copies a template into an agent at spawn, so a running agent keeps its version. Its row shows when its template moved on.
  - **Update instructions** tells it its template's new instructions as a message, when they're all that changed.
  - **Respawn** ends it and spawns it again from the latest version, under the same name and role, keeping its avatar, instructions and spawner. It starts a fresh conversation. A prebuilt agent's respawn gets the server's connections as they are now.
    - Replies to the old agent's messages reach the new one.
    - A respawn that fails says so in the agent's channel, as does a dashboard spawn that fails.
- **Edits take turns:** an edit names the version it was made from (`base_version`). nest-discord refuses it (409) if someone saved a newer one since, or while another save of the template is under way, so nobody's change is silently undone.
- **In nest:**
  - A version stays in nest only while it's its template's latest, or a spawn from it hasn't created its agent yet. A cleanup job deletes the others (`gc_templates` in `src/guild.ts`).
  - "Ask every call" becomes an `ask` rule in the spawn's overrides (`discord-c<id>_*`), which a client's spawn may add since it only takes permissions away. A call it matches is posted with Approve and Deny buttons, reads included.
  - A connection's own "Ask in Discord before each action" setting stays server-wide: it lives on the connection's nest capability.
- **Deleting a template:** nothing new spawns from it. Its agents keep running (a respawn is refused), and its versions leave nest.
- **Removing a connection** first saves a new version, without it, of every template that uses it. Then it deletes from nest every version still there that lists it, and only then the capability.
- **Names** are unique in the server, prebuilt ones included (ignoring case), so a template's name picks it in `/agent spawn`.
- **Ids** come from the name: lowercase letters, digits and `-`, unique in the server, never a prebuilt's (`assistant-2`).
- **Limits:** 25 templates per server (`MAX_TEMPLATES`).
- **Not built:** picking single tools of a connection. nest's spawn overrides can narrow tools, but nest doesn't list a capability's tools to a client, so the dashboard couldn't offer them.

## Commands

`/agent` is a guild-only command. By default it's limited to members with Manage Server; a server's admins can change that under Integrations.

- `/agent spawn template name [instructions] [avatar]`: `template` autocompletes the prebuilt kinds and the server's own templates; a template's name works as well as its id.
- `/agent list`
- `/agent end name`
- `/agent interrupt name`
- `/agent home name [channel]`: make `channel` the agent's home channel; without one, take its home away.

The ask buttons and `/agent interrupt` answer Discord at once and reach nest from the guild's outbox, since Discord allows an interaction only 3 s. A button's message is then edited to say who decided.

Anyone who can mention the role can talk to an agent.

Limits: 10 agents per server (`MAX_AGENTS` in `src/guild.ts`), within the nest grant's `max_agents` for the whole app.

## Setup

1. **Discord application** (https://discord.com/developers/applications):
   - Create an application and a bot.
   - Under OAuth2, add the redirect `https://<worker>/auth/callback` and note the client secret (for the dashboard's sign-in).
   - Under Bot, enable the **Message Content** privileged intent. Without it, pings arrive without their text. Bots in fewer than 100 servers don't need verification for it.
   - Note the Application ID, the Public Key and the bot token.
2. **Configure the Worker:** in `wrangler.jsonc`, set `NEST_CONTROL_PLANE`, `NEST_CELL`, `PUBLIC_BASE_URL` and `DISCORD_APPLICATION_ID`.
3. **The nest API client.** `scripts/nest-client.mjs` makes it (or updates an existing one) with the operator's admin token, and puts its token straight into the Worker's `NEST_CLIENT_TOKEN` secret:
   ```sh
   npm ci
   NEST_ADMIN_TOKEN=<operator admin token> npm run nest-client -- --to-wrangler \
     --service https://mcp.linear.app/ --service https://mcp.notion.com/mcp
   ```
   - It reads the nest URL, cell and bot URL from `wrangler.jsonc`; `--nest`, `--cell` and `--bot` override them. The admin token is read from the environment only, so it stays out of shell history.
   - The grant it writes:
     - `cells`: the cell;
     - `credentials`: `claude_oauth_token`;
     - `mcp_urls`: the bot's own `/mcp`, and each `--service`;
     - up to 50 agents (`--max-agents`), 10 sandboxes (`--max-sandboxes`) and 20 API keys (`--max-keys`).
   - **`--service`:** an MCP server a server's admins may connect, exact or as a prefix ending in `/`. A connection to anything else is refused. Connections need a nest with client-owned MCP credentials.
   - **Run it again** to add services or change limits. It updates the existing client's grant, keeping what's there; `--replace-services` sets the services to exactly those given. The client's token is unchanged unless you pass `--rotate`.
   - **Other options:** `--dry-run` shows the request and sends nothing. Without `--to-wrangler`, the token is printed once on stdout. `--help` lists every option.
   - The client is always named `discord`, because that's the catalog namespace (`NAMESPACE` in `src/catalog.ts`).
4. **Deploy the Worker:**
   ```sh
   for s in DISCORD_BOT_TOKEN DISCORD_PUBLIC_KEY DISCORD_CLIENT_SECRET ADMIN_TOKEN; do npx wrangler secret put $s; done
   npm run deploy   # vite build, then wrangler deploy
   ```
5. **nest's events.** Ask nest for the webhook, then store its secret:
   ```sh
   curl -X POST https://<worker>/admin/nest-webhook -H "authorization: Bearer $ADMIN_TOKEN"
   npx wrangler secret put NEST_WEBHOOK_SECRET   # paste the secret from the answer
   ```
6. **Interactions endpoint.** In the developer portal, under General Information, set it to `https://<worker>/interactions`. Discord verifies it right away; the Worker answers its signed ping.
7. **Setup.** This writes the catalog into nest (the app's three capabilities, then the templates), registers the slash commands and starts the gateway:
   ```sh
   curl -X POST https://<worker>/admin/setup -H "authorization: Bearer $ADMIN_TOKEN"
   ```
   It's idempotent: run it again after changing the catalog or the commands.
8. **Invite the bot:**
   ```
   https://discord.com/oauth2/authorize?client_id=<APP_ID>&scope=bot+applications.commands&permissions=8
   ```
   The permission is Administrator: agents with the server tools manage channels, roles, members and events.

Admin routes all take `Authorization: Bearer $ADMIN_TOKEN`:
- `GET /admin/status`: the gateway's state;
- `POST /admin/gateway/start` and `POST /admin/gateway/stop`: turn the gateway on or off. Start also clears a fatal stop, such as a bad token (close 4004) or disallowed intents (4014).
- `POST /admin/respawn` (`?dry_run=1` only lists): respawns every live agent an app update or a newer template version left behind, in every server; each starts a fresh conversation and is told it was respawned for an update. The **discord respawn** workflow (`.github/workflows/discord-respawn.yml`, run by hand, a dry run by default) calls it with the environment's admin token.
- `GET /admin/audit` (read-only): what nest holds for the app that no server's rows know, and the other way round. It lists the app's live agents and sandboxes in nest, reads each sandbox, and compares them with every server's rows:
  - `unknown_agents`: live in nest, on no row. Nothing ends one, and a sandbox attached to it is never destroyed by its idle TTL: the leak that lasts.
  - `unknown_sandboxes`: live in nest, on no row. A dormant one goes by its idle TTL.
  - `dormant_sandboxes`: a row's sandbox with no agent attached and no VM up.
  - `stale_rows`: a live row whose agent nest doesn't list as live.
  - The **discord audit** workflow (`.github/workflows/discord-audit.yml`, run by hand) calls it with the environment's admin token and prints the report.

## Deploy from GitHub

`.github/workflows/deploy-discord.yml` deploys on every push to `main` that touches `discord/`, or when run by hand. Everything comes from one GitHub environment, `discord` (Settings → Environments; limit it to the `main` branch). Each run:
1. runs typecheck and tests;
2. writes `wrangler.jsonc` from the variables (`scripts/configure.mjs`);
3. builds and deploys;
4. runs `scripts/provision.mjs`, which sets the Worker's secrets, makes or updates the nest client, registers nest's webhook once, and runs setup (the catalog, the slash commands, Discord's interactions URL, the gateway).

Every step is idempotent, and no value is printed.

**Variables:** `wrangler.jsonc` already holds this deployment's values: nest at `https://nest.bitcru.sh`, cell `use1`, the bot at `https://discord-nest.bitcru.sh` (a Workers Custom Domain in the `bitcru.sh` zone, not behind Access), and the Cloudflare account. A variable set on the environment overrides the file's value.

| Name | What |
|---|---|
| `DISCORD_APPLICATION_ID` | **required** unless set in `wrangler.jsonc`: the developer portal's Application ID |
| `NEST_CONTROL_PLANE`, `NEST_CELL`, `PUBLIC_BASE_URL` | optional overrides |
| `NEST_MCP_SERVICES` | optional: the MCP servers admins may connect, separated by spaces, commas or lines (only with `NEST_ADMIN_TOKEN`) |
| `NEST_MAX_AGENTS`, `NEST_MAX_SANDBOXES`, `NEST_MAX_KEYS` | optional: the grant's limits (only with `NEST_ADMIN_TOKEN`) |

**Secrets:**

| Name | What |
|---|---|
| `CLOUDFLARE_API_TOKEN` | a token that deploys Workers to the account with Custom Domains in `bitcru.sh`; the one nest's own `production` environment deploys `projects-nest.bitcru.sh` with does |
| `DISCORD_BOT_TOKEN` | the bot's token |
| `DISCORD_PUBLIC_KEY` | the application's public key |
| `DISCORD_CLIENT_SECRET` | the OAuth2 client secret (the dashboard's sign-in) |
| `ADMIN_TOKEN` | any long random string, for the bot's `/admin/*` |
| `TELEGRAM_BOT_TOKEN` | optional: a Telegram bot's token, from @BotFather, for [Telegram pins](#telegram-pins) |
| `NEST_CLIENT_TOKEN` or `NEST_ADMIN_TOKEN` | optional: how the bot gets into nest, if not through the "nest client" workflow; see below |

**Getting into nest, one of three ways:**
- **The "nest client (discord)" workflow (recommended; nothing to run on your machine):** a second GitHub environment, `nest-admin`, holds `NEST_ADMIN_TOKEN` and `CLOUDFLARE_API_TOKEN`; give it required reviewers. After the bot's first deploy, run the workflow from the Actions tab (the GitHub app works too).
  - It makes the client, or updates its grant: the services and limits are the run's inputs.
  - It puts the client's token straight into the Worker, then starts a deploy, which finishes the setup.
  - The `discord` environment never holds nest's admin token, and the deploy uses the token the Worker already has.
  - Run it again to add a service or change a limit; tick "rotate" for a new token.
- **`NEST_CLIENT_TOKEN`:** the operator makes the client with `scripts/nest-client.mjs` on a machine of their own, and stores the token it prints as this secret of the `discord` environment.
- **`NEST_ADMIN_TOKEN` in the `discord` environment:** fully automatic. Every deploy makes or updates the client, from `NEST_MCP_SERVICES` and the limits. The `discord` environment then holds nest's operator token.

Until the Worker has a client token, a deploy deploys the code and stops before nest's webhook and setup, with a warning saying to run the workflow.

**Still by hand, once, in the Discord developer portal:**
- create the application and its bot;
- turn on the Message Content intent;
- add the OAuth2 redirect `https://<bot>/auth/callback`;
- invite the bot with the link in [Setup](#setup).

The interactions URL is set by the workflow through Discord's API. If Discord refuses it, the run's log says so, and you can set it in the portal.

## Develop

```sh
npm ci
npm run dev        # the Worker and the page together, in workerd, with hot reload
npm run typecheck
npm test
npm run build
```

`npm run dev` needs a `.dev.vars` with the secrets above, a `PUBLIC_BASE_URL` of `http://localhost:5173`, and that redirect added in the developer portal.

There are two test projects:
- `unit` (Node) covers the gateway state machine and the formatting.
- `worker` (workerd, `@cloudflare/vitest-plugin`) runs the Worker and its Durable Objects end to end against fakes of nest, Discord's REST API and a Gateway WebSocket (`test/worker/fakes.ts`). It covers spawning (including an end that races a slow create), routing, replies, rate limits, relays and the hop limit, asks, the MCP tools' channel rule, the server and agents tools (changes held until an admin approves, a spawner's denial, expiry, a retry while Discord is down, private channels kept private, one tool set per URL, spawning by an agent, and proposals only an admin approves), sandbox files both ways (nest's file routes and a multipart-aware webhook in the fakes), nest's events, and the gateway's identify, route and resume. It also covers the dashboard: OAuth through the real routes, a forged state, hashed session ids, who sees which server, losing Manage Server, cross-origin writes, spawning, editing and ending from the API, sign-out, and the page's CSP.

## Decisions and open questions

- **HTTP interactions, not gateway interactions.** Slash commands work even while the gateway reconnects, and Discord's signature authenticates them. Slow work (a spawn) is deferred and finished by a job that edits the answer.
- **One webhook per channel, many identities.** Webhook messages set their own `username` and `avatar_url`, so all agents share the app's webhook in a channel; a thread uses its parent's with `thread_id`. Webhooks made by the application can carry buttons, which the ask approvals need.
- **Replies go to the channel of the latest message.** If an agent is pinged in two channels at once, its next turn's text goes to the later one. The prompt tells agents to use `send_message` to answer elsewhere.
- **Every Discord message taints the agent's session** (nest's rule for relayed senders). The MCP capability uses `when_tainted: allow`, because posting to Discord is the agents' whole job. Sinks in other capabilities (hands' egress, for example) still follow nest's taint rules.
- **An agent's channel rule is per agent, not per message.** The tools reach public channels plus the channel the agent was last talked to in, and replies go to that channel. If someone pings an agent in a private channel while it works on a request from a public one, the gate opens for the private channel during that work, and an answer meant for one channel can land in the other. The agent's memory is also shared across channels, so it can repeat what it read anywhere. Don't use one agent in both private and public channels; spawn one for each.
- **Deleting an agent's role by hand** leaves the agent reachable only by replies. `/agent end` is how to remove an agent.
- **Three capabilities, three URLs.** nest keys an MCP server's tool list by its URL and signs `Nest-Identity` for that URL, and the identity doesn't name the capability. So a template can give the server tools or the spawning tools only as capabilities of their own, each at its own path; each path serves and calls only its own tools.
- **Two kinds of approval.** A connection's call is nest's own ask (the agent's spawner or an admin answers, and the call waits). A server change that deletes or grants, and a proposed template, are the app's: only an administrator (a change) or someone with Manage Server (a template) approves, the post shows the whole change, and the call answers at once while the result arrives as a message. nest's rules can't hold these: the platform's own allow for MCP tools comes first.
- **Open:** one gateway connection serves up to 2,500 guilds; past that Discord requires sharding (close code 4011, which stops the gateway as fatal).
- **Open:** `GatewayDO` keeps an outbound WebSocket, so the object stays in memory and is billed for duration while connected (Durable Objects can't hibernate outbound sockets; unverified whether the runtime ever evicts an object holding one: the watchdog covers it either way).
