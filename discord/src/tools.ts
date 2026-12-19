// The agents' tools, served by src/mcp.ts and named in the capabilities (src/catalog.ts), so nest's connector and
// retries agree with what the server does. Three sets, one capability and URL each: the Discord tools every agent
// has (/mcp), shaping the server (/mcp/server), and spawning agents and proposing templates (/mcp/agents).

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Reads only: nest may retry it, and it is not a sink. */
  readOnly?: boolean;
  /** Safe to run twice with the same arguments. */
  idempotent?: boolean;
  /** Destroys something (MCP's destructiveHint). */
  destructive?: boolean;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const snowflake = (description: string) => ({ type: "string", pattern: "^\\d{1,25}$", description });

export const TOOLS: ToolDef[] = [
  {
    name: "send_message",
    description:
      "Post a message as yourself in a channel or thread of your server. Long text is split into several messages. Mention people as <@user id> and other agents as <@&role id> (the agent gets your message). With a sandbox, attach files you published with publish_file by their ids (files); a message may then have no text.",
    inputSchema: obj(
      {
        channel_id: snowflake("The channel or thread id."),
        content: { type: "string", maxLength: 8000, description: "The text, in Discord markdown (may be empty when files are given)." },
        files: {
          type: "array",
          items: { type: "string", pattern: "^fil_[0-9A-Za-z]{1,64}$" },
          maxItems: 4,
          uniqueItems: true,
          description: "Files to attach, by the ids publish_file gave you (fil_…): at most 4, and 10 MB in all (what doesn't fit is left out, and the message says so).",
        },
      },
      ["channel_id"],
    ),
  },
  {
    name: "edit_message",
    description: "Change the text of a message you posted (only yours, and only for 30 days). Nobody is notified of an edit, so pinging someone in it doesn't reach them: post anew for that.",
    inputSchema: obj(
      { channel_id: snowflake("The channel or thread id."), message_id: snowflake("Your message's id."), content: { type: "string", minLength: 1, maxLength: 2000, description: "The new text, in Discord markdown (one message: at most 2,000 characters)." } },
      ["channel_id", "message_id", "content"],
    ),
    idempotent: true,
  },
  {
    name: "pin_message",
    description: "Pin a message (anyone's) in a channel or thread, or unpin it with pinned: false.",
    inputSchema: obj({ channel_id: snowflake("The channel or thread id."), message_id: snowflake("The message id."), pinned: { type: "boolean", description: "false to unpin (default true)." } }, ["channel_id", "message_id"]),
    idempotent: true,
  },
  {
    name: "add_reaction",
    description: "React to a message with an emoji (a unicode emoji like 👍, or a custom one as name:id). The reaction shows as the server's nest bot, not as you.",
    inputSchema: obj({ channel_id: snowflake("The channel or thread id."), message_id: snowflake("The message id."), emoji: { type: "string", minLength: 1, maxLength: 100 } }, ["channel_id", "message_id", "emoji"]),
    idempotent: true,
  },
  {
    name: "read_messages",
    description: "A channel's recent messages, newest last: each with its id, author and text.",
    inputSchema: obj(
      {
        channel_id: snowflake("The channel or thread id."),
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many (default 30)." },
        before: snowflake("Only messages before this message id, to page back."),
      },
      ["channel_id"],
    ),
    readOnly: true,
    idempotent: true,
  },
  {
    name: "open_attachments",
    description:
      "Open a message's attachments: shows you its pictures (up to 4 at a time, scaled down), the text of text files (code, CSV, JSON, logs, up to 100 KB each), and a voice message's transcript. Other kinds of file are only described.",
    inputSchema: obj({ channel_id: snowflake("The channel or thread id."), message_id: snowflake("The message id.") }, ["channel_id", "message_id"]),
    readOnly: true,
    idempotent: true,
  },
  { name: "list_channels", description: "The server's text channels: id, name and topic.", inputSchema: obj({}), readOnly: true, idempotent: true },
  { name: "list_agents", description: "The other agents in this server: name, kind and the role to mention them by.", inputSchema: obj({}), readOnly: true, idempotent: true },
  {
    name: "report_problem",
    description:
      "Tell the server's admins that something you need is broken or missing: a connection failing, a tool erroring, a permission you lack, a file that isn't there. It shows on the bot's dashboard (not in Discord); the same report again only updates it.",
    inputSchema: obj({ problem: { type: "string", minLength: 1, maxLength: 500, description: "What's wrong and what it stops you doing." } }, ["problem"]),
    idempotent: true,
  },
];

const CHANNEL_NAME = { type: "string", minLength: 1, maxLength: 100 };
const ARCHIVE_MINUTES = { type: "integer", enum: [60, 1440, 4320, 10080], description: "Minutes without messages before it's archived (default 1440: a day)." };

/** Shaping the server: what `discord/server` lists. Only public channels and threads; agents manage only what agents made. */
export const SERVER_TOOLS: ToolDef[] = [
  {
    name: "create_channel",
    description: "Make a public channel in your server: a text channel (default), a forum (its posts are threads), or a category to group channels under. Everyone in the server can see it.",
    inputSchema: obj(
      {
        name: { ...CHANNEL_NAME, description: "Its name (Discord writes a text channel's in lowercase-with-dashes)." },
        kind: { type: "string", enum: ["text", "forum", "category"], description: "text (default), forum or category." },
        topic: { type: "string", maxLength: 1024, description: "What it's for, shown at its top (not for a category)." },
        category_id: snowflake("A public category to put it in (not for a category)."),
      },
      ["name"],
    ),
  },
  {
    name: "create_thread",
    description:
      "Start a public thread in a text or announcement channel, from one of its messages (message_id) or on its own, optionally with a first message from you; in a forum, start a post (a thread) whose first message (content, required) is yours.",
    inputSchema: obj(
      {
        channel_id: snowflake("The text, announcement or forum channel."),
        name: { ...CHANNEL_NAME, description: "The thread's name." },
        message_id: snowflake("Start it from this message of the channel (not in a forum)."),
        content: { type: "string", maxLength: 8000, description: "A first message from you in it (required in a forum)." },
        auto_archive_minutes: ARCHIVE_MINUTES,
      },
      ["channel_id", "name"],
    ),
  },
  {
    name: "list_threads",
    description: "The server's open public threads (forum posts too): id, name, the channel they're in, and whether agents made them.",
    inputSchema: obj({ channel_id: snowflake("Only this channel's threads.") }),
    readOnly: true,
    idempotent: true,
  },
  {
    name: "edit_channel",
    description:
      "Change a channel, category or thread that agents made: rename it, set its topic or slowmode, move it to another public category (or none, with category_id null); for a thread, archive, unarchive or lock it (only a moderator unlocks). Only public ones.",
    inputSchema: obj(
      {
        channel_id: snowflake("The channel, category or thread."),
        name: CHANNEL_NAME,
        topic: { type: "string", maxLength: 1024, description: "Empty to clear it (text and forum channels)." },
        category_id: { anyOf: [snowflake("A public category."), { type: "null" }], description: "Move a channel into this category, or out of any with null." },
        slowmode_s: { type: "integer", minimum: 0, maximum: 21600, description: "Seconds each person waits between messages (0: off)." },
        archived: { type: "boolean", description: "A thread: archive (true) or bring back (false)." },
        locked: { type: "boolean", description: "A thread: lock it (true), so only moderators may bring it back. Agents don't unlock." },
        auto_archive_minutes: ARCHIVE_MINUTES,
      },
      ["channel_id"],
    ),
    idempotent: true,
  },
  {
    name: "delete_channel",
    description: "Delete a channel, category or thread that agents made, with its messages. Waits for someone in the server to approve it.",
    inputSchema: obj({ channel_id: snowflake("The channel, category or thread."), name: { ...CHANNEL_NAME, description: "Its current name, so whoever approves sees which one." } }, ["channel_id", "name"]),
    idempotent: true,
    destructive: true,
  },
];

/** Bringing in agents: what `discord/agents` lists. Spawning is always allowed; a new template waits for an admin. */
export const AGENT_TOOLS: ToolDef[] = [
  {
    name: "list_templates",
    description: "The templates agents can be spawned from here: the prebuilt kinds and the server's own, each with its id, name, description, model and whether it has a sandbox.",
    inputSchema: obj({}),
    readOnly: true,
    idempotent: true,
  },
  {
    name: "spawn_agent",
    description:
      "Spawn an agent in your server from a template (its id or name) that gives it no more than you have. It gets a mentionable role named after it, introduces itself in channel_id (by default where you were last talked to), and you get a message once it's live.",
    inputSchema: obj(
      {
        template: { type: "string", minLength: 1, maxLength: 60, description: "A template's id or name (list_templates)." },
        name: { type: "string", minLength: 1, maxLength: 32, description: "Its name, unique in the server: what people ping." },
        instructions: { type: "string", maxLength: 1500, description: "What it's for here and who asked: it reads them when it arrives." },
        channel_id: snowflake("Where it introduces itself (a public text channel, or where you were last talked to)."),
      },
      ["template", "name"],
    ),
  },
  {
    name: "end_agent",
    description: "End an agent you spawned (it leaves the server and its role goes).",
    inputSchema: obj({ name: { type: "string", minLength: 1, maxLength: 32 } }, ["name"]),
    idempotent: true,
    destructive: true,
  },
  {
    name: "create_template",
    description:
      "Propose a new template, a kind of agent to spawn: posted with Approve and Deny buttons where you were last talked to, for someone with Manage Server. Answers at once; you get a message with the decision.",
    inputSchema: obj(
      {
        name: { type: "string", minLength: 1, maxLength: 40, description: "Its name, unique in the server." },
        description: { type: "string", maxLength: 120, description: "One line: what it's for." },
        instructions: { type: "string", minLength: 1, maxLength: 1400, description: "Its role: what agents spawned from it do, and how." },
        model: { type: "string", enum: ["default", "sonnet", "opus", "haiku", "fable"], description: "default unless the work needs another." },
        effort: { type: "string", enum: ["default", "low", "medium", "high", "xhigh", "max"], description: "How hard it thinks: default unless the work needs more or less." },
        web: { type: "boolean", description: "Web search and fetch (default true)." },
        tasks: { type: "boolean", description: "A task list (default true)." },
        timers: { type: "boolean", description: "Timers that wake it later (default true)." },
        sandbox: { type: "boolean", description: "A Linux sandbox of its own, to write and run code (default false)." },
        server: { type: "boolean", description: "Makes and manages channels and threads (default false)." },
        spawning: { type: "boolean", description: "Spawns agents and proposes templates itself (default false)." },
      },
      ["name", "instructions"],
    ),
  },
];

/** The sets by the path that serves them (src/worker.ts). */
export const TOOLSETS: Record<string, ToolDef[]> = { "/mcp": TOOLS, "/mcp/server": SERVER_TOOLS, "/mcp/agents": AGENT_TOOLS };
