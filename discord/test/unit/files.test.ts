import { describe, expect, it } from "vitest";
import { readUpTo, safeFilename } from "../../src/media";
import { filenameOf, FILE_ID } from "../../src/nest";

const stream = (...chunks: number[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      chunks.forEach((n, i) => c.enqueue(new Uint8Array(n).fill(i + 1)));
      c.close();
    },
  });

describe("files", () => {
  it("read a file's name from nest's content-disposition, UTF-8 first", () => {
    expect(filenameOf(`attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20v2.pdf`)).toBe("résumé v2.pdf");
    expect(filenameOf(`attachment; filename="plain \\"q\\".txt"`)).toBe('plain "q".txt');
    expect(filenameOf(`attachment; filename=bare.csv; size=3`)).toBe("bare.csv");
    expect(filenameOf(`attachment; filename*=UTF-8''%E0%A4%A; filename="fallback.bin"`)).toBe("fallback.bin");
    expect(filenameOf("attachment")).toBeNull();
    expect(filenameOf(null)).toBeNull();
  });

  it("make names safe for an attachment and a line of text", () => {
    expect(safeFilename("../../etc/passwd")).toBe("passwd");
    expect(safeFilename("C:\\Users\\me\\report.pdf")).toBe("report.pdf");
    expect(safeFilename("<@&123> @everyone `x`.txt")).toBe("__&123_ _everyone _x_.txt");
    expect(safeFilename(".env")).toBe("_env");
    expect(safeFilename("a\nb\u0000c")).toBe("a_b_c");
    expect(safeFilename("")).toBe("file");
    expect(safeFilename("x".repeat(300))).toHaveLength(100);
  });

  it("read a stream up to a limit, and give up past it", async () => {
    expect(await readUpTo(stream(3, 4), 7)).toEqual(new Uint8Array([1, 1, 1, 2, 2, 2, 2]));
    expect(await readUpTo(stream(3, 4), 6)).toBeNull();
    expect(await readUpTo(stream(), 0)).toEqual(new Uint8Array(0));
  });

  it("know nest's file ids", () => {
    expect(FILE_ID.test("fil_01jabcdefghjkmnpqrstvwxyz0")).toBe(true);
    for (const bad of ["fil_", "sbx_123", "fil_../x", "fil_a b"]) expect(FILE_ID.test(bad), bad).toBe(false);
  });
});
