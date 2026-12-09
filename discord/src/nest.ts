// A thin typed client of nest's public client interface (nest: docs/control-plane/api/clients/): the
// routes this app uses and nothing of nest's code. Every call carries the client's token. Creates carry an
// `Idempotency-Key`, so a create whose answer was lost is sent again without making a second agent or
// sandbox. A 503 or 409 that nest marks `retryable` is retried a few times; anything else is the caller's.
// The token is never logged or put in an error.

export class NestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(`nest ${status} ${code}: ${message}`);
  }
  /** A refusal that will repeat: retrying the same call can't succeed. */
  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && !this.retryable && this.status !== 408 && this.status !== 429;
  }
}

export interface NestConfig {
  base: string;
  token: string;
  cell: string;
  timeoutMs?: number;
}

export type Labels = Record<string, string>;

/** A row of nest's listings: an agent or sandbox id, its labels and when it was made. */
export type Listed = { id: string; labels: Labels; created_ms: number | null };

/** A file nest stores for an agent (nest: the client API's files): ids are `fil_…`. */
export interface FileRef {
  id: string;
  name: string;
  size: number;
  media_type?: string;
  sha256: string;
}

/** The biggest file nest stores. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** A file id as nest makes them. */
export const FILE_ID = /^fil_[0-9A-Za-z]{1,64}$/;

export interface AgentView {
  agent: string;
  state?: string;
  owner?: string | null;
  client?: string | null;
  labels?: Labels;
  [k: string]: unknown;
}

const TOKEN = /^nest_cli_([A-Za-z0-9]+)_[0-9a-f]{64}$/;

/** The client id a token belongs to (`nest_cli_<id>_<secret>` → `cli_<id>`), or null. */
export function clientIdOf(token: string | undefined): string | null {
  const m = token ? TOKEN.exec(token) : null;
  return m ? `cli_${m[1]}` : null;
}

const ATTEMPTS = 3;
const FIRST_WAIT_MS = 200;

export class Nest {
  constructor(private readonly config: NestConfig) {}

  /**
   * One request, retried on a `retryable` 503 or 409: the response when it's a success (its body unread), else
   * a NestError. `raw` is a body sent as it is (a file's bytes), not as JSON.
   */
  private async send(
    method: string,
    path: string,
    o: { json?: unknown; raw?: { body: Uint8Array; type: string }; query?: Record<string, string | string[]>; idempotencyKey?: string; accept?: string; timeoutMs?: number } = {},
  ): Promise<Response> {
    const url = new URL(path, this.config.base);
    for (const [k, v] of Object.entries(o.query ?? {})) for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, one);
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url.toString(), {
        method,
        headers: {
          authorization: `Bearer ${this.config.token}`,
          accept: o.accept ?? "application/json",
          "user-agent": "nest-discord/1",
          ...(o.json !== undefined ? { "content-type": "application/json" } : o.raw ? { "content-type": o.raw.type } : {}),
          ...(o.idempotencyKey ? { "idempotency-key": o.idempotencyKey } : {}),
        },
        ...(o.json !== undefined ? { body: JSON.stringify(o.json) } : o.raw ? { body: o.raw.body as Uint8Array<ArrayBuffer> } : {}),
        signal: AbortSignal.timeout(o.timeoutMs ?? this.config.timeoutMs ?? 15_000),
      });
      if (res.ok) return res;
      const err = parseError(res.status, await res.text());
      if ((err.status === 503 || err.status === 409) && err.retryable && attempt < ATTEMPTS) {
        await new Promise((r) => setTimeout(r, FIRST_WAIT_MS * 2 ** (attempt - 1)));
        continue;
      }
      throw err;
    }
  }

  async call<T>(method: string, path: string, body?: unknown, o: { query?: Record<string, string | string[]>; idempotencyKey?: string } = {}): Promise<T> {
    const res = await this.send(method, path, { ...o, ...(body === undefined ? {} : { json: body }) });
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  createSandbox(r: { labels: Labels; idle_ttl_ms?: number }, idempotencyKey: string): Promise<{ sandbox: string; state?: string }> {
    return this.call("POST", "/v1/sandboxes", { ...r, cell: this.config.cell }, { idempotencyKey });
  }

  /** `overrides` only narrow the template (nest's SpawnerOverrides): here, `ask` rules placed before its own. */
  createAgent(
    r: { template: string; sandbox?: string; labels: Labels; start?: boolean; overrides?: { rules: { pattern: string; decision: "ask" | "deny"; reason?: string }[] } },
    idempotencyKey: string,
  ): Promise<AgentView> {
    return this.call("POST", "/v1/agents", { ...r, cell: this.config.cell }, { idempotencyKey });
  }

  getAgent(agent: string): Promise<AgentView> {
    return this.call("GET", `/v1/agents/${encodeURIComponent(agent)}`);
  }

  /** Every live agent or sandbox in the app's subtree (`GET /v1/agents`, `/v1/sandboxes`), all pages. */
  async listLive(kind: "agent" | "sandbox"): Promise<Listed[]> {
    const plural = kind === "agent" ? "agents" : "sandboxes";
    const out: Listed[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const r: { [k: string]: unknown; next_cursor?: string | null } = await this.call("GET", `/v1/${plural}`, undefined, {
        query: { state: "live", limit: "100", ...(cursor ? { cursor } : {}) },
      });
      for (const m of (r[plural] as Record<string, unknown>[] | undefined) ?? []) {
        out.push({ id: String(m[kind]), labels: (m.labels as Labels | undefined) ?? {}, created_ms: typeof m.created_ms === "number" ? m.created_ms : null });
      }
      cursor = r.next_cursor ?? null;
      if (!cursor) return out;
    }
    throw new Error(`more than 100 pages of ${plural}`);
  }

  /** A sandbox's record: whether it's dormant (no agent attached, no VM up) since when, and its idle TTL. */
  getSandbox(sandbox: string): Promise<{ sandbox: string; labels?: Labels; dormant_since_ms?: number; idle_ttl_ms?: number; host?: string | null }> {
    return this.call("GET", `/v1/sandboxes/${encodeURIComponent(sandbox)}`);
  }

  /**
   * Post to an agent's inbox. `requestId` makes a retry land once. A `from` other than the client itself
   * is a label of the app's own (1-64 of letters, digits, spaces and `. _ / @ + -`) and taints the session.
   * `files`: up to 10 of the agent's uploaded files (`uploadFile`), put in its sandbox by its runner.
   */
  postInbox(agent: string, text: string, o: { requestId?: string; from?: string; files?: string[] } = {}): Promise<{ message: unknown }> {
    return this.call("POST", `/v1/agents/${encodeURIComponent(agent)}/inbox`, {
      text,
      ...(o.from ? { from: o.from } : {}),
      ...(o.requestId ? { request_id: o.requestId } : {}),
      ...(o.files?.length ? { files: o.files } : {}),
    });
  }

  /**
   * Upload a file for one of the client's agents (at most MAX_FILE_BYTES), to hand it over with `postInbox`'s
   * `files`. `idempotencyKey` makes a retried upload answer the same file.
   */
  async uploadFile(agent: string, name: string, bytes: Uint8Array, o: { mediaType?: string; idempotencyKey?: string } = {}): Promise<FileRef> {
    const res = await this.send("POST", `/v1/agents/${encodeURIComponent(agent)}/files`, {
      raw: { body: bytes, type: o.mediaType || "application/octet-stream" },
      query: { name },
      ...(o.idempotencyKey ? { idempotencyKey: o.idempotencyKey } : {}),
      timeoutMs: 120_000,
    });
    return ((await res.json()) as { file: FileRef }).file;
  }

  /**
   * One of an agent's files (one it published, or one uploaded for it), its body unread: the caller reads it,
   * or cancels it when it's more than it wants. A file of another agent is a 404, as is one past its retention.
   */
  async getFile(agent: string, file: string): Promise<{ name: string; size: number; media_type: string | null; body: ReadableStream<Uint8Array> }> {
    const res = await this.send("GET", `/v1/agents/${encodeURIComponent(agent)}/files/${encodeURIComponent(file)}`, { accept: "*/*", timeoutMs: 120_000 });
    const length = res.headers.get("content-length");
    const size = length === null ? NaN : Number(length);
    const type = res.headers.get("content-type");
    return {
      name: filenameOf(res.headers.get("content-disposition")) ?? file,
      size: Number.isFinite(size) && size >= 0 ? size : -1,
      media_type: type && type !== "application/octet-stream" ? type : null,
      body: res.body ?? new ReadableStream({ start: (c) => c.close() }),
    };
  }

  interrupt(agent: string): Promise<unknown> {
    return this.call("POST", `/v1/agents/${encodeURIComponent(agent)}/interrupt`);
  }

  /** End an agent for good, destroying the sandbox made for it. */
  endAgent(agent: string, reason: string): Promise<unknown> {
    return this.call("POST", `/v1/agents/${encodeURIComponent(agent)}/stop`, { end: true, destroy_sandbox: true, reason });
  }

  destroySandbox(sandbox: string): Promise<unknown> {
    return this.call("DELETE", `/v1/sandboxes/${encodeURIComponent(sandbox)}`);
  }

  /** Answer an ask. An approval approves only when the answer is an approving word ("approve"). */
  answerAsk(agent: string, ask: string, answer: string): Promise<unknown> {
    return this.call("POST", `/v1/agents/${encodeURIComponent(agent)}/asks/${encodeURIComponent(ask)}/answer`, { answer });
  }

  /** Write a catalog entry in the client's namespace (`<client-name>/<entry>`). */
  putCatalog(kind: "templates" | "capabilities", name: string, body: unknown): Promise<unknown> {
    const [ns, entry] = name.split("/");
    return this.call("PUT", `/v1/catalog/${kind}/${encodeURIComponent(ns!)}/${encodeURIComponent(entry!)}`, body);
  }

  /** Delete a catalog entry of the client's own; one already gone is fine. Deleting an `{authorize}` capability revokes its tokens (nest). */
  async deleteCatalog(kind: "templates" | "capabilities", name: string): Promise<void> {
    const [ns, entry] = name.split("/");
    try {
      await this.call("DELETE", `/v1/catalog/${kind}/${encodeURIComponent(ns!)}/${encodeURIComponent(entry!)}`);
    } catch (e) {
      if (!(e instanceof NestError && e.status === 404)) throw e;
    }
  }

  /** Store or replace one of the client's write-only secrets. */
  async putSecret(name: string, value: string, description: string): Promise<void> {
    await this.call("PUT", `/v1/clients/self/secrets/${encodeURIComponent(name)}`, { value, description });
  }

  async deleteSecret(name: string): Promise<void> {
    try {
      await this.call("DELETE", `/v1/clients/self/secrets/${encodeURIComponent(name)}`);
    } catch (e) {
      if (!(e instanceof NestError && e.status === 404)) throw e;
    }
  }

  /**
   * Start authorizing an `{authorize}` capability of the client's namespace (nest:
   * docs/control-plane/api/clients/#mcp-credentials): the URL to send a person to. They approve there and land
   * on nest's callback page.
   */
  oauthStart(name: string): Promise<{ authorize_url: string; expires_ms: number; issuer?: string }> {
    const [ns, entry] = name.split("/");
    return this.call("POST", `/v1/catalog/capabilities/${encodeURIComponent(ns!)}/${encodeURIComponent(entry!)}/oauth`);
  }

  /** Its authorization's state (`authorized`, `reauthorize`, `unauthorized`), never a token. */
  oauthStatus(name: string): Promise<{ status: string; issuer?: string; scope?: string | null; reason?: string | null }> {
    const [ns, entry] = name.split("/");
    return this.call("GET", `/v1/catalog/capabilities/${encodeURIComponent(ns!)}/${encodeURIComponent(entry!)}/oauth`);
  }

  /** Set the client's webhook. nest shows its signing secret once, in this answer. */
  setWebhook(url: string): Promise<{ secret?: string; [k: string]: unknown }> {
    return this.call("PUT", "/v1/clients/self/webhook", { url });
  }
}

function parseError(status: number, text: string): NestError {
  try {
    const e = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown; retryable?: unknown } }).error;
    if (e && typeof e === "object") {
      return new NestError(status, typeof e.code === "string" ? e.code : "error", typeof e.message === "string" ? e.message : "", e.retryable === true);
    }
  } catch {
    // not JSON: a proxy's own page
  }
  return new NestError(status, "http", text.slice(0, 200), false);
}

/** The file name in a `content-disposition` header: RFC 5987's `filename*=UTF-8''…`, else a plain `filename=`. */
export function filenameOf(header: string | null): string | null {
  if (!header) return null;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      return decodeURIComponent(star[1]!.trim()) || null;
    } catch {
      // not valid percent-encoding: try the plain one
    }
  }
  const plain = /filename\s*=\s*("((?:[^"\\]|\\.)*)"|[^;]+)/i.exec(header);
  if (!plain) return null;
  return (plain[2] !== undefined ? plain[2].replace(/\\(.)/g, "$1") : plain[1]!.trim()) || null;
}

export function nestFrom(env: { NEST_CONTROL_PLANE: string; NEST_CELL: string; NEST_CLIENT_TOKEN?: string }): Nest | null {
  return env.NEST_CLIENT_TOKEN ? new Nest({ base: env.NEST_CONTROL_PLANE, token: env.NEST_CLIENT_TOKEN, cell: env.NEST_CELL }) : null;
}
