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

  async call<T>(method: string, path: string, body?: unknown, o: { query?: Record<string, string | string[]>; idempotencyKey?: string } = {}): Promise<T> {
    const url = new URL(path, this.config.base);
    for (const [k, v] of Object.entries(o.query ?? {})) for (const one of Array.isArray(v) ? v : [v]) url.searchParams.append(k, one);
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url.toString(), {
        method,
        headers: {
          authorization: `Bearer ${this.config.token}`,
          accept: "application/json",
          "user-agent": "nest-discord/1",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(o.idempotencyKey ? { "idempotency-key": o.idempotencyKey } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 15_000),
      });
      const text = await res.text();
      if (res.ok) return (text ? JSON.parse(text) : {}) as T;
      const err = parseError(res.status, text);
      if ((err.status === 503 || err.status === 409) && err.retryable && attempt < ATTEMPTS) {
        await new Promise((r) => setTimeout(r, FIRST_WAIT_MS * 2 ** (attempt - 1)));
        continue;
      }
      throw err;
    }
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

  /**
   * Post to an agent's inbox. `requestId` makes a retry land once. A `from` other than the client itself
   * is a label of the app's own (1-64 of letters, digits, spaces and `. _ / @ + -`) and taints the session.
   */
  postInbox(agent: string, text: string, o: { requestId?: string; from?: string } = {}): Promise<{ message: unknown }> {
    return this.call("POST", `/v1/agents/${encodeURIComponent(agent)}/inbox`, {
      text,
      ...(o.from ? { from: o.from } : {}),
      ...(o.requestId ? { request_id: o.requestId } : {}),
    });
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

export function nestFrom(env: { NEST_CONTROL_PLANE: string; NEST_CELL: string; NEST_CLIENT_TOKEN?: string }): Nest | null {
  return env.NEST_CLIENT_TOKEN ? new Nest({ base: env.NEST_CONTROL_PLANE, token: env.NEST_CLIENT_TOKEN, cell: env.NEST_CELL }) : null;
}
