// Discord refuses the whole command set (and with it /admin/setup) if one name or description breaks its limits.
// https://discord.com/developers/docs/interactions/application-commands#application-command-object

import { describe, expect, it } from "vitest";
import { COMMANDS } from "../../src/commands";

interface Opt { name: string; description: string; options?: Opt[] }

function* walk(opts: Opt[], path: string): Generator<[string, Opt]> {
  for (const o of opts) {
    yield [`${path}/${o.name}`, o];
    yield* walk(o.options ?? [], `${path}/${o.name}`);
  }
}

describe("slash commands", () => {
  it("keep within Discord's limits: names 1-32 lowercase, descriptions 1-100, at most 25 options each", () => {
    for (const [path, o] of walk(COMMANDS as Opt[], "")) {
      expect(o.name, path).toMatch(/^[-_\p{Ll}\p{N}]{1,32}$/u);
      expect(o.description.length, `${path}: ${o.description}`).toBeGreaterThan(0);
      expect(o.description.length, `${path}: ${o.description}`).toBeLessThanOrEqual(100);
      expect((o.options ?? []).length, path).toBeLessThanOrEqual(25);
    }
  });
});
