// The agents' MCP servers at /mcp, /mcp/server and /mcp/agents (one per capability, src/tools.ts' TOOLSETS): MCP
// Streamable HTTP, one JSON-RPC message per POST, answered with JSON (no SSE, no sessions), the methods nest uses
// (nest: docs/interfaces/remote-mcp/). Every request must carry a valid Nest-Identity (src/identity.ts) for that
// URL, which nest signs only for an agent whose capabilities name it; the caller's labels name its guild, whose
// GuildDO runs the tool.

import { type Env, guild } from "./env";
import { verifyIdentity } from "./identity";
import { clientIdOf } from "./nest";
import { TOOLSETS } from "./tools";

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

type Rpc = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const answer = (id: Rpc["id"], result: unknown) => json({ jsonrpc: "2.0", id: id ?? null, result });
const rpcError = (id: Rpc["id"], code: number, message: string) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
/** A tool's own failure: the model sees it; it isn't a protocol error. */
const toolError = (id: Rpc["id"], message: string) => answer(id, { content: [{ type: "text", text: message }], isError: true });

/** Whether `path` is one of the agents' MCP servers. */
export const isMcpPath = (path: string) => Object.hasOwn(TOOLSETS, path);

export async function handleMcp(request: Request, env: Env, path = "/mcp"): Promise<Response> {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const tools = TOOLSETS[path];
  if (!tools) return new Response(null, { status: 404 });
  const client = clientIdOf(env.NEST_CLIENT_TOKEN);
  if (!client) return new Response(null, { status: 503 });
  let verdict;
  try {
    verdict = await verifyIdentity(request.headers.get("nest-identity"), { issuer: env.NEST_CONTROL_PLANE, audience: `${env.PUBLIC_BASE_URL}${path}`, client });
  } catch {
    // nest's keys couldn't be fetched: nothing is proven, so nothing is answered.
    return new Response(null, { status: 503 });
  }
  if (!verdict.ok) return new Response(null, { status: verdict.status });
  const caller = verdict.caller;

  let msg: Rpc;
  try {
    msg = (await request.json()) as Rpc;
  } catch {
    return rpcError(null, -32700, "parse error");
  }
  if (typeof msg !== "object" || msg === null || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcError(null, -32600, "invalid request");

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      const protocolVersion = typeof asked === "string" && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0];
      return answer(msg.id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "nest-discord", version: "1" } });
    }
    case "notifications/initialized":
      return new Response(null, { status: 202 });
    case "ping":
      return answer(msg.id, {});
    case "tools/list":
      return answer(msg.id, {
        tools: tools.map((t) => ({
          name: t.name, description: t.description, inputSchema: t.inputSchema,
          annotations: { readOnlyHint: !!t.readOnly, idempotentHint: !!t.idempotent, destructiveHint: !!t.destructive },
        })),
      });
    case "tools/call": {
      // The connector lists tools for every agent; it names no agent, so it calls nothing.
      if (caller.kind !== "agent") return new Response(null, { status: 403 });
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      if (typeof name !== "string") return rpcError(msg.id, -32602, "tools/call needs a name");
      if (typeof args !== "object" || args === null || Array.isArray(args)) return rpcError(msg.id, -32602, "arguments must be an object");
      // Only this server's own tools: an agent reaches another set only through the capability that names its URL.
      if (!tools.some((t) => t.name === name)) return toolError(msg.id, `no tool ${name}`);
      const meta = msg.params?._meta as Record<string, unknown> | undefined;
      const callKey = typeof meta?.["nest/call"] === "string" ? (meta["nest/call"] as string) : null;
      const r = await guild(env, caller.guild).mcpCall(caller.guild, { agent: caller.agent, name: caller.name }, name, args as Record<string, unknown>, callKey);
      // Not this guild's live agent (ended, or replaced): refused outright, not a tool's failure.
      if ("forbidden" in r) return new Response(null, { status: 403 });
      if ("error" in r) return toolError(msg.id, r.error);
      // Pictures go as they are, with no structuredContent (a client may drop images beside it).
      if ("content" in r) return answer(msg.id, { content: r.content });
      return answer(msg.id, { content: [{ type: "text", text: r.result }], structuredContent: JSON.parse(r.result) });
    }
    default:
      if (msg.id === undefined) return new Response(null, { status: 202 });
      return rpcError(msg.id, -32601, `method ${msg.method} not found`);
  }
}
