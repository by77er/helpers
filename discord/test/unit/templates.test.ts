import { describe, expect, it } from "vitest";
import { AGENTS_CAPABILITY, capability, COMMON_PROMPT, commonPrompt, customTemplate, prebuiltSpec, readTemplateSpec, SERVER_CAPABILITY, spawnFingerprint, spawnOverrides, template, templateId, versionChange, type TemplateSpec } from "../../src/catalog";

const base: TemplateSpec = { title: "Desk", description: "", instructions: "Help.", model: "default", web: true, tasks: true, timers: true, sandbox: false, connections: [] };

describe("server templates", () => {
  it("read a spec: trimmed, connections only the server's, once each and in the server's order", () => {
    const r = readTemplateSpec({ title: "  Support   desk ", instructions: " Help. \r\n", model: "haiku", web: true, sandbox: 1, connections: [{ entry: "cb", ask: false }, { entry: "ca" }, { entry: "cb", ask: true }] }, ["ca", "cb"]);
    expect(r).toEqual({ spec: { title: "Support desk", description: "", instructions: "Help.", model: "haiku", web: true, tasks: false, timers: false, sandbox: false, connections: [{ entry: "ca", ask: false }, { entry: "cb", ask: true }] } });
    expect(readTemplateSpec({ ...base, connections: [{ entry: "cz" }] }, ["ca"])).toHaveProperty("error");
    expect(readTemplateSpec({ ...base, model: "gpt-5" }, [])).toHaveProperty("error");
    expect(readTemplateSpec({ ...base, model: "fable" }, [])).toMatchObject({ spec: { model: "fable" } });
    expect(readTemplateSpec({ ...base, title: "x".repeat(41) }, [])).toHaveProperty("error");
    expect(readTemplateSpec({ ...base, instructions: "" }, [])).toHaveProperty("error");
    expect(readTemplateSpec([base], [])).toHaveProperty("error");
  });

  it("name ids from titles: nest's entry rules, never a prebuilt's, unique", () => {
    const taken = new Set(["desk"]);
    expect(templateId("Desk", (x) => taken.has(x))).toBe("desk-2");
    expect(templateId("Engineer", () => false)).toBe("engineer-2");
    expect(templateId("123 go", () => false)).toBe("t123-go");
    expect(templateId("!", () => false)).toBe("tt");
    expect(templateId("Ünïcode Désk with a very long name indeed", () => false)).toMatch(/^[a-z][a-z0-9-]{1,15}$/);
  });

  it("become nest templates: capabilities, built-ins, model and prompt from the switches", () => {
    const t = customTemplate({ ...base, model: "opus", web: false, tasks: true, timers: false, sandbox: true, connections: [{ entry: "ca", ask: true }] });
    expect(t.capabilities).toEqual(["nest", "hands", "discord/discord", "discord/ca"]);
    expect(t.launch).toMatchObject({ model: "opus", builtin_tools: ["TaskCreate", "TaskGet", "TaskUpdate", "TaskList"] });
    expect(t.hands).toBe("required");
    expect(t.launch.system_prompt.text).not.toContain("timer_set");
    expect(t.launch.system_prompt.text).toContain("connected external services");
    expect(customTemplate(base).launch).not.toHaveProperty("model");
    expect(customTemplate({ ...base, model: "fable" }).launch.model).toBe("claude-fable-5-2");
    expect(customTemplate(base).launch.system_prompt.text).not.toContain("connected external services");
  });

  it("ask only about the connections marked so", () => {
    expect(spawnOverrides(base)).toBeNull();
    expect(spawnOverrides({ ...base, connections: [{ entry: "ca", ask: false }, { entry: "cb", ask: true }] })!.rules.map((r) => [r.pattern, r.decision])).toEqual([["discord-cb_*", "ask"]]);
  });

  it("tell an instructions change from one that needs a respawn", () => {
    expect(versionChange(base, { ...base, title: "Other", description: "d" })).toBe("same");
    expect(versionChange(base, { ...base, instructions: "Other." })).toBe("instructions");
    for (const change of [{ model: "opus" as const }, { web: false }, { sandbox: true }, { connections: [{ entry: "ca", ask: false }] }]) expect(versionChange(base, { ...base, ...change })).toBe("respawn");
  });

  it("leave the prebuilt templates as they were", () => {
    expect(COMMON_PROMPT).toBe(commonPrompt({ timers: true, connections: true, sandbox: true }));
    expect(COMMON_PROMPT.split("\n")).toHaveLength(12);
    // Only an agent with a sandbox is told how files reach it and how it sends them.
    expect(commonPrompt({ timers: true, connections: true }).split("\n")).toHaveLength(11);
    expect(template({ title: "", description: "", prompt: "", hands: false }).launch.system_prompt.text).not.toContain("publish_file");
    expect(template({ title: "", description: "", prompt: "", hands: true }).launch.system_prompt.text).toContain("call publish_file with its path");
    expect(customTemplate({ ...base, sandbox: true }).launch.system_prompt.text).toContain("send_message with files");
    expect(customTemplate(base).launch.system_prompt.text).not.toContain("publish_file");
    // A prebuilt as a starting point makes the same agent as the prebuilt.
    const pre = prebuiltSpec("scribe")!;
    expect(customTemplate(pre).launch.builtin_tools).toEqual(template({ title: "", description: "", prompt: "", hands: false }).launch.builtin_tools);
    expect(prebuiltSpec("nope")).toBeNull();
  });

  it("give the Discord tools without an allowlist, so a tool added later reaches live agents", () => {
    const mcp = capability("https://bot.test").mcp as Record<string, unknown>;
    expect(mcp).not.toHaveProperty("tools");
    expect(mcp.read_only).toContain("open_attachments");
  });

  it("fingerprint what the app's code gives a spawn, leaving out what template versions track", () => {
    const B = "https://bot.test";
    const fp = (spec: TemplateSpec) => spawnFingerprint(B, { template: "desk", spec }, []);
    // The same inputs, the same digest; a server template's instructions don't count (its versions track them).
    expect(fp(base)).toBe(fp({ ...base }));
    expect(fp({ ...base, instructions: "Other." })).toBe(fp(base));
    // What an agent would notice does.
    expect(fp({ ...base, sandbox: true })).not.toBe(fp(base));
    expect(fp({ ...base, connections: [{ entry: "ca", ask: true }] })).not.toBe(fp({ ...base, connections: [{ entry: "ca", ask: false }] }));
    // So does the capability (another server URL stands in for any change to it).
    expect(spawnFingerprint("https://other.test", { template: "desk", spec: base }, [])).not.toBe(fp(base));
    // A prebuilt: its own template, with the connections it was given.
    const scribe = spawnFingerprint(B, { template: "scribe", spec: null }, []);
    expect(scribe).toMatch(/^[0-9a-f]+$/);
    expect(spawnFingerprint(B, { template: "scribe", spec: null }, ["ca"])).not.toBe(scribe);
    expect(spawnFingerprint(B, { template: "nope", spec: null }, [])).toBeNull();
  });

  it("give a version the server and agents tools only when it says so, and keep older versions as they were", () => {
    // Off unless asked, and not written at all when off: a version saved before the switches reads the same.
    expect(readTemplateSpec(base, [])).toEqual({ spec: base });
    expect(readTemplateSpec({ ...base, server: true, spawning: true }, [])).toEqual({ spec: { ...base, server: true, spawning: true } });
    expect(customTemplate(base).capabilities).toEqual(["nest", "timers", "discord/discord"]);
    expect(customTemplate({ ...base, server: true, spawning: true }).capabilities).toEqual(["nest", "timers", "discord/discord", SERVER_CAPABILITY, AGENTS_CAPABILITY]);
    expect(versionChange(base, { ...base, server: true })).toBe("respawn");
    expect(versionChange(base, { ...base, server: false })).toBe("same");
    // This release's digest of `base`: it changed on purpose (the message header's time, report_problem, a trimmed
    // prompt and the server tools' wording reach an agent only at spawn); any other change marks every agent as behind.
    expect(spawnFingerprint("https://bot.test", { template: "desk", spec: base }, [])).toBe("1b6698a6fb5717");
    expect(spawnFingerprint("https://bot.test", { template: "desk", spec: { ...base, server: true } }, [])).not.toBe("1b6698a6fb5717");
    // The prebuilt ones get both, and a template proposed by an agent has shorter instructions.
    expect(template({ title: "", description: "", prompt: "", hands: false }).capabilities).toEqual(["nest", "timers", "discord/discord", SERVER_CAPABILITY, AGENTS_CAPABILITY]);
    expect(prebuiltSpec("assistant")).toMatchObject({ server: true, spawning: true });
    expect(readTemplateSpec({ ...base, instructions: "x".repeat(1501) }, [], { instructions: 1500 })).toEqual({ error: "a template's instructions are 1-1,500 characters" });
  });
});

describe("a template's effort", () => {
  it("is Claude Code's default unless set, goes into the launch, and needs a respawn to change", () => {
    expect(readTemplateSpec({ ...base, effort: "default" }, [])).toEqual({ spec: base });
    expect(readTemplateSpec({ ...base, effort: "high" }, [])).toEqual({ spec: { ...base, effort: "high" } });
    expect(readTemplateSpec({ ...base, effort: "extreme" }, [])).toEqual({ error: "the effort is default or one of low, medium, high, xhigh, max" });
    expect(customTemplate(base).launch).not.toHaveProperty("effort");
    expect(customTemplate({ ...base, effort: "max" }).launch).toMatchObject({ effort: "max" });
    expect(versionChange(base, { ...base, effort: "low" })).toBe("respawn");
    expect(versionChange({ ...base, effort: "low" }, { ...base, effort: "low", instructions: "Other." })).toBe("instructions");
    // A version without one keeps its digest; one with it differs.
    expect(spawnFingerprint("https://bot.test", { template: "desk", spec: { ...base, effort: "low" } }, [])).not.toBe(spawnFingerprint("https://bot.test", { template: "desk", spec: base }, []));
  });
});
