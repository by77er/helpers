// Generated avatars: `GET /avatars/v1/<seed>.png`, the same picture for the same seed, always. It's the
// app's mark (src/ui/Orbit.tsx) varied per seed: one to three ink orbits around an ink point on a paper
// ground, with one accent satellite on an orbit. Paper and accent come in six muted pairs from the
// dashboard's palette, so agents tell apart at a glance in a channel.
//
// Drawn here, with no image library: each pixel's coverage comes from its distance to each shape (so edges
// are anti-aliased in one pass), and the PNG is encoded by hand, deflated with CompressionStream. A picture
// is ~10 KB and takes a few milliseconds of CPU. The answer is cached in the colo's cache and marked
// immutable, so Discord's media proxy and browsers keep it too. `v1` is the style: a change to the drawing
// goes under a new version, so no cache ever serves an old picture under a new one's URL.

export const AVATAR_VERSION = "v1";
export const AVATAR_SIZE = 256;
const MAX_SEED = 100;

/** The path of a seed's avatar. */
export const avatarPath = (seed: string) => `/avatars/${AVATAR_VERSION}/${encodeURIComponent(seed)}.png`;
/** Its full URL, on this Worker. */
export const avatarUrl = (base: string, seed: string) => `${base.replace(/\/+$/, "")}${avatarPath(seed)}`;
/** The seed of an agent without an avatar of its own: its server and name, so a respawn keeps its face. */
export const agentAvatarSeed = (guildId: string, name: string) => `${guildId}/${name}`;

type RGB = readonly [number, number, number];
const hex = (h: string): RGB => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

/** The dashboard's light tokens (src/ui/styles.css): ink, and paper/accent pairs. */
const INK = hex("#1b1a17");
export const PALETTES: readonly { paper: RGB; accent: RGB }[] = [
  { paper: hex("#f4f1ea"), accent: hex("#33507a") }, // paper, accent
  { paper: hex("#ebe7dd"), accent: hex("#4d6b4f") }, // paper-2, live
  { paper: hex("#e4e9f0"), accent: hex("#33507a") }, // accent tint
  { paper: hex("#e6ece3"), accent: hex("#4d6b4f") }, // live tint
  { paper: hex("#f1e8d6"), accent: hex("#9a6a1c") }, // warn tint
  { paper: hex("#f1e3dd"), accent: hex("#9b3b2b") }, // danger tint
];

/** What a seed draws, in unit coordinates: the picture spans [-1, 1] on both axes, y down. */
export interface Design {
  palette: number;
  orbits: { rx: number; ry: number; angle: number }[];
  /** The satellite: on orbit `on`, at parameter `t` (radians). */
  satellite: { on: number; t: number };
}

/** Deterministic: 32 bytes of SHA-256 over the version and seed pick every choice. */
export async function design(seed: string): Promise<Design> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`nest-discord avatar ${AVATAR_VERSION}\n${seed}`)));
  let i = 0;
  const unit = () => {
    const v = ((h[i % 32]! << 8) | h[(i + 1) % 32]!) / 65536;
    i += 2;
    return v;
  };
  const palette = Math.floor(unit() * PALETTES.length);
  const r = unit();
  const count = r < 0.25 ? 1 : r < 0.8 ? 2 : 3;
  const base = unit() * Math.PI;
  // Orbits spread evenly in angle, each nudged a little, so two never lie on top of each other.
  const orbits = Array.from({ length: count }, (_, k) => ({
    rx: 0.56 + unit() * 0.16,
    ry: (count === 1 ? 0.3 : 0.2) + unit() * 0.18,
    angle: base + (k * Math.PI) / count + (unit() - 0.5) * (Math.PI / (count * 4)),
  }));
  return { palette, orbits, satellite: { on: Math.floor(unit() * count), t: unit() * Math.PI * 2 } };
}

/** RGB pixels (row-major, 3 bytes each) of a design at `size` square. */
export function draw(d: Design, size = AVATAR_SIZE): Uint8Array {
  const { paper, accent } = PALETTES[d.palette]!;
  const px = new Uint8Array(size * size * 3);
  const scale = size / 2; // unit → pixels
  const stroke = 0.032 * scale; // half the orbit line's width, in pixels (~1 px across at Discord's 40 px)
  const orbits = d.orbits.map((o) => ({ ...o, cos: Math.cos(o.angle), sin: Math.sin(o.angle) }));
  const so = orbits[d.satellite.on]!;
  const ex = so.rx * Math.cos(d.satellite.t);
  const ey = so.ry * Math.sin(d.satellite.t);
  const sat = { x: ex * so.cos - ey * so.sin, y: ex * so.sin + ey * so.cos };
  const satR = 0.1 * scale;
  const haloR = satR + 0.045 * scale;
  const coreR = 0.095 * scale;
  const clamp = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / scale - 1;
      const v = (y + 0.5) / scale - 1;
      let r = paper[0];
      let gr = paper[1];
      let b = paper[2];
      const over = (col: RGB, a: number) => {
        if (a <= 0) return;
        r += (col[0] - r) * a;
        gr += (col[1] - gr) * a;
        b += (col[2] - b) * a;
      };
      // Orbits: distance to an ellipse ≈ |f| / |∇f|, good near the curve, which is all a stroke needs.
      for (const o of orbits) {
        const lx = u * o.cos + v * o.sin;
        const ly = -u * o.sin + v * o.cos;
        const f = (lx * lx) / (o.rx * o.rx) + (ly * ly) / (o.ry * o.ry) - 1;
        const gx = (2 * lx) / (o.rx * o.rx);
        const gy = (2 * ly) / (o.ry * o.ry);
        const g = Math.sqrt(gx * gx + gy * gy);
        if (g < 1e-6) continue;
        over(INK, clamp(stroke - (Math.abs(f) / g) * scale + 0.5));
      }
      const r0 = Math.sqrt(u * u + v * v) * scale;
      over(INK, clamp(coreR - r0 + 0.5));
      const du = u - sat.x;
      const dv = v - sat.y;
      const rs = Math.sqrt(du * du + dv * dv) * scale;
      over(paper, clamp(haloR - rs + 0.5)); // a gap in the orbit around the satellite
      over(accent, clamp(satR - rs + 0.5));
      const o = (y * size + x) * 3;
      px[o] = Math.round(r);
      px[o + 1] = Math.round(gr);
      px[o + 2] = Math.round(b);
    }
  }
  return px;
}

// ---- PNG ----

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** zlib (RFC 1950), which is what CompressionStream's "deflate" writes and PNG's IDAT holds. */
async function zlib(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** An 8-bit RGB PNG of `rgb` pixels, `size` square. */
export async function encodePng(rgb: Uint8Array, size: number): Promise<Uint8Array<ArrayBuffer>> {
  const row = size * 3;
  const raw = new Uint8Array((row + 1) * size); // each row: filter type 0, then its pixels
  for (let y = 0; y < size; y++) raw.set(rgb.subarray(y * row, (y + 1) * row), y * (row + 1) + 1);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, size);
  dv.setUint32(4, size);
  ihdr.set([8, 2, 0, 0, 0], 8); // bit depth 8, colour type 2 (RGB), deflate, filter 0, no interlace
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", await zlib(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** A seed's avatar as PNG bytes. */
export async function renderAvatar(seed: string, size = AVATAR_SIZE): Promise<Uint8Array<ArrayBuffer>> {
  return encodePng(draw(await design(seed), size), size);
}

// ---- the route ----

/** The seed in `/avatars/v1/<seed>.png`, or null for any other path or an unusable seed. */
export function seedOf(path: string): string | null {
  const m = /^\/avatars\/v1\/([^/]+)\.png$/.exec(path);
  if (!m) return null;
  let seed: string;
  try {
    seed = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  return seed.length >= 1 && seed.length <= MAX_SEED ? seed : null;
}

/**
 * `GET|HEAD /avatars/v1/<seed>.png`. Answered from the colo's cache when it holds the picture, else drawn and
 * cached under the seed's canonical URL (the query is ignored), before answering.
 */
export async function handleAvatar(request: Request, path: string): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405, headers: { allow: "GET, HEAD" } });
  const seed = seedOf(path);
  if (seed === null) return new Response(null, { status: 404 });
  const key = new Request(new URL(avatarPath(seed), request.url).toString());
  // workers-types' CacheStorage has `default`; the DOM lib this file also compiles against doesn't.
  const cache = (caches as unknown as { default: Cache }).default;
  let res = await cache.match(key);
  if (!res) {
    res = new Response(await renderAvatar(seed), {
      headers: {
        "content-type": "image/png",
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      },
    });
    await cache.put(key, res.clone());
  }
  return request.method === "HEAD" ? new Response(null, res) : res;
}
