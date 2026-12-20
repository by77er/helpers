import type { DirectoryDO } from "./directory";
import type { GatewayDO } from "./gateway";
import type { GuildDO } from "./guild";
import type { SessionDO } from "./sessions";

export interface Env {
  GATEWAY: DurableObjectNamespace<GatewayDO>;
  GUILD: DurableObjectNamespace<GuildDO>;
  DIRECTORY: DurableObjectNamespace<DirectoryDO>;
  SESSIONS: DurableObjectNamespace<SessionDO>;
  /** Workers AI: voice notes are transcribed with Whisper (src/media.ts). */
  AI?: Ai;
  /** Cloudflare Images: open_attachments shrinks big pictures for the model. */
  IMAGES?: ImagesBinding;
  /** The dashboard's built page (Vite's client build). */
  ASSETS?: Fetcher;

  /** nest's base URL: the API, the `iss` of every Nest-Identity token, and where its JWKS is. */
  NEST_CONTROL_PLANE: string;
  /** The cell the app's agents and sandboxes run in. */
  NEST_CELL: string;
  /** This Worker's own base URL. Its MCP server is `${PUBLIC_BASE_URL}/mcp`, exactly as the catalog names it. */
  PUBLIC_BASE_URL: string;
  /** The Discord application's id (the developer portal's "Application ID"). */
  DISCORD_APPLICATION_ID: string;

  // Secrets (wrangler secret put), never in wrangler.jsonc.
  /** The `discord` API client's token (`POST /v1/admin/clients`, shown once). */
  NEST_CLIENT_TOKEN?: string;
  /** The secret `PUT /v1/clients/self/webhook` showed; signs POST /hooks/nest. */
  NEST_WEBHOOK_SECRET?: string;
  /** The bot user's token. */
  DISCORD_BOT_TOKEN?: string;
  /** The application's Ed25519 public key (hex): signs POST /interactions. */
  DISCORD_PUBLIC_KEY?: string;
  /** The application's OAuth2 client secret: the dashboard's Discord sign-in. */
  DISCORD_CLIENT_SECRET?: string;
  /** Bearer token for /admin/*. */
  ADMIN_TOKEN?: string;
  /** Optional: the Telegram bot's token (@BotFather), for the groups whose pins agents read (src/telegram.ts). */
  TELEGRAM_BOT_TOKEN?: string;
}

export const guild = (env: Env, id: string) => env.GUILD.get(env.GUILD.idFromName(id));
export const gateway = (env: Env) => env.GATEWAY.get(env.GATEWAY.idFromName("gateway"));
export const directory = (env: Env) => env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
export const sessions = (env: Env) => env.SESSIONS.get(env.SESSIONS.idFromName("sessions"));
