import { describe, expect, it } from "vitest";
import { attachmentKind, base64Length, clock, describeAttachment, humanBytes, isDiscordCdn, sniffImage, toBase64, voiceNote } from "../../src/media";

const a = (o: Record<string, unknown>) => ({ id: "1", filename: "f", url: "https://cdn.discordapp.com/f", ...o });

describe("media", () => {
  it("fetches only Discord's CDN, over https on its own port", () => {
    expect(isDiscordCdn("https://cdn.discordapp.com/attachments/1/2/a.png?ex=1")).toBe(true);
    expect(isDiscordCdn("https://media.discordapp.net/attachments/1/2/a.png")).toBe(true);
    for (const bad of ["http://cdn.discordapp.com/a", "https://cdn.discordapp.com.evil.test/a", "https://evil.test/cdn.discordapp.com", "https://cdn.discordapp.com:8443/a", "https://user@evil.test", "not a url"]) {
      expect(isDiscordCdn(bad), bad).toBe(false);
    }
  });

  it("knows a picture by its bytes, not its name", () => {
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("image/png");
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(new TextEncoder().encode("GIF89a"))).toBe("image/gif");
    expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("<svg xmlns=…>"))).toBeNull();
  });

  it("finds a voice message's note only when Discord flags it as one", () => {
    const note = a({ content_type: "audio/ogg", duration_secs: 3 });
    expect(voiceNote({ flags: 1 << 13, attachments: [note] })).toBe(note);
    expect(voiceNote({ flags: 0, attachments: [note] })).toBeNull();
    expect(attachmentKind(note, { flags: 0, attachments: [note] })).toBe("other");
    expect(attachmentKind(note, { flags: 1 << 13, attachments: [note] })).toBe("voice");
  });

  it("sorts attachments into pictures, text files and the rest", () => {
    const m = { attachments: [] };
    expect(attachmentKind(a({ content_type: "image/webp" }), m)).toBe("image");
    expect(attachmentKind(a({ content_type: "image/svg+xml" }), m)).toBe("other");
    expect(attachmentKind(a({ content_type: "text/csv; charset=utf-8" }), m)).toBe("text");
    expect(attachmentKind(a({ filename: "main.rs", content_type: "application/octet-stream" }), m)).toBe("text");
    expect(attachmentKind(a({ content_type: "application/json" }), m)).toBe("text");
    expect(attachmentKind(a({ filename: "report.pdf", content_type: "application/pdf" }), m)).toBe("other");
  });

  it("describes and encodes", () => {
    expect(describeAttachment(a({ filename: "cat.png", content_type: "image/png", width: 1920, height: 1080, size: 1_300_000 }))).toBe("cat.png (image/png, 1920×1080, 1.2 MB)");
    expect(humanBytes(512)).toBe("512 B");
    expect(clock(402)).toBe("6:42");
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(toBase64(big)).toBe(Buffer.from(big).toString("base64"));
    expect(toBase64(big).length).toBe(base64Length(big.length));
  });
});
