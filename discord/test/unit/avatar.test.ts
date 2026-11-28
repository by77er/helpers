import { describe, expect, it } from "vitest";
import { AVATAR_SIZE, crc32, design, PALETTES, renderAvatar, seedOf } from "../../src/avatar";

/** The chunks of a PNG, each checked against its CRC. */
function chunks(png: Uint8Array) {
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const out: { type: string; data: Uint8Array }[] = [];
  for (let o = 8; o < png.length; ) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
    expect(dv.getUint32(o + 8 + len)).toBe(crc32(png.subarray(o + 4, o + 8 + len)));
    out.push({ type, data: png.subarray(o + 8, o + 8 + len) });
    o += 12 + len;
  }
  return out;
}

const inflate = async (z: Uint8Array) => new Uint8Array(await new Response(new Blob([z as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());

/** Decode our own PNG (8-bit RGB, filter 0 on every row): a pixel reader. */
async function pixels(png: Uint8Array) {
  const c = chunks(png);
  expect(c.map((x) => x.type)).toEqual(["IHDR", "IDAT", "IEND"]);
  const ih = new DataView(c[0]!.data.buffer, c[0]!.data.byteOffset);
  const size = ih.getUint32(0);
  expect(ih.getUint32(4)).toBe(size);
  expect([...c[0]!.data.subarray(8)]).toEqual([8, 2, 0, 0, 0]);
  const raw = await inflate(c[1]!.data);
  expect(raw.length).toBe((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) expect(raw[y * (size * 3 + 1)]).toBe(0);
  return { size, at: (x: number, y: number) => [...raw.subarray(y * (size * 3 + 1) + 1 + x * 3, y * (size * 3 + 1) + 4 + x * 3)] };
}

describe("generated avatars", () => {
  it("are valid PNGs: paper at the corner, the ink point at the centre", async () => {
    const seed = "1234/Scout";
    const img = await pixels(await renderAvatar(seed));
    expect(img.size).toBe(AVATAR_SIZE);
    const d = await design(seed);
    expect(img.at(0, 0)).toEqual([...PALETTES[d.palette]!.paper]);
    expect(img.at(AVATAR_SIZE / 2, AVATAR_SIZE / 2)).toEqual([0x1b, 0x1a, 0x17]);
  });

  it("are the same for the same seed and differ between seeds", async () => {
    const a = await renderAvatar("g/Scout");
    expect(await renderAvatar("g/Scout")).toEqual(a);
    const designs = await Promise.all(["g/Scout", "g/Quill", "g/Atlas", "g/Wren", "h/Scout"].map(design));
    expect(new Set(designs.map((d) => JSON.stringify(d))).size).toBe(designs.length);
  });

  it("draw one to three orbits, inside the circle Discord crops to, with the satellite on one of them", async () => {
    for (let i = 0; i < 200; i++) {
      const d = await design(`seed-${i}`);
      expect(d.orbits.length).toBeGreaterThanOrEqual(1);
      expect(d.orbits.length).toBeLessThanOrEqual(3);
      for (const o of d.orbits) expect(Math.max(o.rx, o.ry)).toBeLessThan(0.8);
      expect(d.satellite.on).toBeLessThan(d.orbits.length);
      expect(d.palette).toBeLessThan(PALETTES.length);
    }
  });

  it("take a seed of 1 to 100 characters from the path, and nothing else", () => {
    expect(seedOf("/avatars/v1/abc.png")).toBe("abc");
    expect(seedOf(`/avatars/v1/${encodeURIComponent("12/Scout Two")}.png`)).toBe("12/Scout Two");
    expect(seedOf(`/avatars/v1/${"x".repeat(100)}.png`)).toBe("x".repeat(100));
    expect(seedOf(`/avatars/v1/${"x".repeat(101)}.png`)).toBeNull();
    expect(seedOf("/avatars/v1/.png")).toBeNull();
    expect(seedOf("/avatars/v1/%E0%A4%A.png")).toBeNull();
    expect(seedOf("/avatars/v2/abc.png")).toBeNull();
    expect(seedOf("/avatars/v1/a/b.png")).toBeNull();
  });
});
