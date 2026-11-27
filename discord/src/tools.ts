// The agents' Discord tools, served at /mcp (src/mcp.ts) and named in the capability (src/catalog.ts),
// so nest's connector and retries agree with what the server does.

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Reads only: nest may retry it, and it is not a sink. */
  readOnly?: boolean;
  /** Safe to run twice with the same arguments. */
  idempotent?: boolean;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const snowflake = (description: string) => ({ type: "string", pattern: "^\\d{1,25}$", description });

export const TOOLS: ToolDef[] = [
  {
    name: "send_message",
    description:
      "Post a message as yourself in a channel or thread of your server. Long text is split into several messages. Mention people as <@user id> and other agents as <@&role id> (the agent gets your message).",
    inputSchema: obj({ channel_id: snowflake("The channel or thread id."), content: { type: "string", minLength: 1, maxLength: 8000, description: "The text, in Discord markdown." } }, ["channel_id", "content"]),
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
  { name: "list_channels", description: "The server's text channels: id, name and topic.", inputSchema: obj({}), readOnly: true, idempotent: true },
  { name: "list_agents", description: "The other agents in this server: name, kind and the role to mention them by.", inputSchema: obj({}), readOnly: true, idempotent: true },
];
