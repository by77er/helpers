import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BOT = "https://bot.test";

describe("the avatar route", () => {
  it("draws a seed's avatar as a cacheable PNG, keeps it in the cache, and answers it again from there", async () => {
    const url = `${BOT}/avatars/v1/${encodeURIComponent("42/Scout")}.png`;
    const cache = (caches as unknown as { default: Cache }).default;
    expect(await cache.match(url)).toBeUndefined();
    const res = await SELF.fetch(`${url}?size=9`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    const body = new Uint8Array(await res.arrayBuffer());
    expect([...body.subarray(0, 4)]).toEqual([137, 80, 78, 71]);
    // Cached under the seed's own URL, without the query.
    const held = await cache.match(url);
    expect(held).toBeDefined();
    expect(new Uint8Array(await held!.arrayBuffer())).toEqual(body);
    // What the cache holds is what's answered: a different picture planted there comes back.
    await cache.put(url, new Response("cached", { headers: { "content-type": "text/plain", "cache-control": "public, max-age=60" } }));
    expect(await (await SELF.fetch(url)).text()).toBe("cached");
  });

  it("answers HEAD without a body, and refuses other methods and unusable seeds", async () => {
    const head = await SELF.fetch(`${BOT}/avatars/v1/head.png`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toBe("image/png");
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    expect((await SELF.fetch(`${BOT}/avatars/v1/x.png`, { method: "POST" })).status).toBe(405);
    expect((await SELF.fetch(`${BOT}/avatars/v1/${"x".repeat(101)}.png`)).status).toBe(404);
    expect((await SELF.fetch(`${BOT}/avatars/v1/%E0%A4%A.png`)).status).toBe(404);
    expect((await SELF.fetch(`${BOT}/avatars/v2/x.png`)).status).toBe(404);
  });
});
