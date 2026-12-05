// Attachments for agents: voice notes become text (Workers AI's Whisper), and `open_attachments` hands the
// model pictures (shrunk with Cloudflare Images) and text files as MCP content. The bot only ever fetches
// Discord's own CDN, from URLs Discord gave it, never one an agent names.

import type { Attachment, Message } from "./discord";

/** Discord's message flag for a voice message: one audio attachment, with a duration and a waveform. */
export const IS_VOICE_MESSAGE = 1 << 13;

/** The longest voice note transcribed, and how many seconds a server may transcribe a day (UTC). */
export const VOICE_MAX_SECS = 300;
export const VOICE_DAILY_SECS = 120 * 60;

/** The Whisper model: multilingual, $0.0005 a minute. */
export const WHISPER = "@cf/openai/whisper-large-v3-turbo";

/** The biggest file the bot downloads for an agent: a picture before shrinking, a voice note, a text file. */
export const MAX_FETCH_BYTES = 20 * 1024 * 1024;
/** A text file's bytes shown to the model, at most. */
export const MAX_TEXT_BYTES = 100 * 1024;
/** Pictures in one open_attachments answer. */
export const MAX_IMAGES = 4;
/**
 * The base64 an open_attachments answer may carry in all. nest relays a tool's answer up to 1 MiB of JSON,
 * so this leaves room for the rest.
 */
export const ANSWER_BUDGET = 900 * 1024;
/** A picture's longest edge for the model (Claude scales larger ones down anyway), and its size untouched. */
export const IMAGE_EDGE = 1568;
const SMALL_IMAGE_BYTES = 300 * 1024;

export type ImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

/** The picture type `b` really is, by its first bytes (whatever its name or content type say). */
export function sniffImage(b: Uint8Array): ImageType | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return null;
}

/** A message's voice note, if it is a voice message. */
export function voiceNote(m: Pick<Message, "flags" | "attachments">): Attachment | null {
  if (((m.flags ?? 0) & IS_VOICE_MESSAGE) === 0) return null;
  return (m.attachments ?? []).find((a) => (a.content_type ?? "").startsWith("audio/")) ?? null;
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const TEXT_TYPES = /^(text\/|application\/(json|xml|yaml|x-yaml|toml|javascript|typescript|x-sh|x-python|sql|csv|x-ndjson|ld\+json|graphql))/;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ndjson|ya?ml|toml|ini|cfg|conf|log|xml|html?|s?css|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|sql|lua|r|tex|diff|patch|env\.example|gitignore|dockerfile)$/i;

export type AttachmentKind = "image" | "voice" | "text" | "other";

export function attachmentKind(a: Attachment, m: Pick<Message, "flags" | "attachments">): AttachmentKind {
  const type = (a.content_type ?? "").split(";")[0]!.trim().toLowerCase();
  if (IMAGE_TYPES.has(type)) return "image";
  if (voiceNote(m)?.id === a.id) return "voice";
  if (TEXT_TYPES.test(type) || TEXT_EXT.test(a.filename)) return "text";
  return "other";
}

/** `n` bytes as people read them. */
export function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Seconds as m:ss. */
export function clock(secs: number): string {
  const s = Math.max(0, Math.round(secs));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** How an attachment is described to an agent: name, type, size, and a picture's dimensions. */
export function describeAttachment(a: Attachment): string {
  const bits = [a.content_type?.split(";")[0], a.width && a.height ? `${a.width}×${a.height}` : null, a.size ? humanBytes(a.size) : null].filter(Boolean);
  return `${a.filename}${bits.length ? ` (${bits.join(", ")})` : ""}`;
}

/** Only Discord's CDN, over https: the bot fetches nothing else for an agent. */
export function isDiscordCdn(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "cdn.discordapp.com" || u.hostname === "media.discordapp.net") && (u.port === "" || u.port === "443");
  } catch {
    return false;
  }
}

export class FetchProblem extends Error {
  constructor(
    message: string,
    /** Discord said no (an expired link, a deleted file): fetching it again won't help. */
    readonly gone = false,
  ) {
    super(message);
  }
}

/** An attachment's bytes, at most `max` of them (`clip`: stop there, else refuse a bigger file). */
export async function fetchAttachment(url: string, max: number, clip = false): Promise<{ bytes: Uint8Array; clipped: boolean }> {
  if (!isDiscordCdn(url)) throw new FetchProblem("not a Discord attachment", true);
  // A redirect is refused, not followed: the bot fetches Discord's CDN and nothing it points elsewhere.
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(20_000) });
  if (!res.ok) {
    await res.body?.cancel();
    throw new FetchProblem(`Discord's CDN answered ${res.status}`, res.status === 403 || res.status === 404);
  }
  const declared = Number(res.headers.get("content-length"));
  if (!clip && Number.isFinite(declared) && declared > max) {
    await res.body?.cancel();
    throw new FetchProblem(`it's ${humanBytes(declared)}, over the ${humanBytes(max)} limit`, true);
  }
  const reader = res.body!.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  let clipped = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > max) {
      if (!clip) {
        await reader.cancel();
        throw new FetchProblem(`it's over the ${humanBytes(max)} limit`, true);
      }
      parts.push(value.subarray(0, max - n));
      n = max;
      clipped = true;
      await reader.cancel();
      break;
    }
    parts.push(value);
    n += value.length;
  }
  const bytes = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return { bytes, clipped };
}

/** A stream's bytes, or null (the stream cancelled) once it's over `max`. */
export async function readUpTo(body: ReadableStream<Uint8Array>, max: number): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * A file name fit for a Discord attachment and a line of text: no path, no control characters, nothing
 * that marks up or mentions (`<>@` and backticks), at most 100 characters.
 */
export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f<>@`|*]/g, "_").trim().slice(0, 100);
  return clean.replace(/^\.+/, (d) => "_".repeat(d.length)) || "file";
}

export function toBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Base64's length for `n` bytes. */
export const base64Length = (n: number) => 4 * Math.ceil(n / 3);

const streamOf = (b: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(b);
      c.close();
    },
  });

/** The text Whisper hears in a voice note. */
export async function transcribe(ai: Ai, audio: Uint8Array, hint: string | null): Promise<string> {
  const out = (await ai.run(WHISPER, { audio: toBase64(audio), vad_filter: true, ...(hint ? { initial_prompt: hint } : {}) })) as { text?: unknown };
  return typeof out.text === "string" ? out.text.trim() : "";
}

/**
 * A picture fit for the model: small ones as they are, others scaled down to IMAGE_EDGE as WebP. A GIF keeps
 * only its first frame.
 */
export async function shrinkImage(images: ImagesBinding, bytes: Uint8Array, type: ImageType, dims: { width?: number; height?: number }): Promise<{ bytes: Uint8Array; type: ImageType }> {
  const small = bytes.length <= SMALL_IMAGE_BYTES && (dims.width ?? Infinity) <= IMAGE_EDGE && (dims.height ?? Infinity) <= IMAGE_EDGE;
  if (small) return { bytes, type };
  const out = await images
    .input(streamOf(bytes))
    .transform({ width: IMAGE_EDGE, height: IMAGE_EDGE, fit: "scale-down" })
    .output({ format: "image/webp", quality: 80 });
  return { bytes: new Uint8Array(await out.response().arrayBuffer()), type: "image/webp" };
}
