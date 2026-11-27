#!/usr/bin/env node
// Write the deployment's vars into wrangler.jsonc from the environment (a GitHub environment's variables in
// the deploy workflow), keeping the file's comments and everything else: NEST_CONTROL_PLANE, NEST_CELL,
// PUBLIC_BASE_URL, DISCORD_APPLICATION_ID. Every one must be set, or nothing is written.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const VARS = ["NEST_CONTROL_PLANE", "NEST_CELL", "PUBLIC_BASE_URL", "DISCORD_APPLICATION_ID"];

const CHECKS = {
  NEST_CONTROL_PLANE: (v) => /^https:\/\/[^/?#\s]+(\/[^?#\s]*)?$/.test(v),
  NEST_CELL: (v) => /^[a-z][a-z0-9-]{0,30}$/.test(v),
  PUBLIC_BASE_URL: (v) => /^https:\/\/[^/?#\s]+$/.test(v.replace(/\/+$/, "")),
  DISCORD_APPLICATION_ID: (v) => /^\d{5,25}$/.test(v),
};

/** `text` with each var's value replaced (the key must already be in the file's `vars`). Throws on a missing or malformed value. */
export function configure(text, env) {
  const missing = VARS.filter((k) => !env[k]);
  if (missing.length) throw new Error(`set ${missing.join(", ")} (the GitHub environment's variables)`);
  let out = text;
  for (const k of VARS) {
    const v = k === "PUBLIC_BASE_URL" || k === "NEST_CONTROL_PLANE" ? env[k].replace(/\/+$/, "") : env[k];
    if (!CHECKS[k](v)) throw new Error(`${k} isn't valid: ${v}`);
    const re = new RegExp(`("${k}"\\s*:\\s*)"(?:[^"\\\\]|\\\\.)*"`);
    if (!re.test(out)) throw new Error(`wrangler.jsonc has no ${k} in its vars`);
    out = out.replace(re, (_, head) => `${head}${JSON.stringify(v)}`);
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "wrangler.jsonc");
  try {
    writeFileSync(file, configure(readFileSync(file, "utf8"), process.env));
    process.stderr.write(`wrangler.jsonc: ${VARS.map((k) => `${k}=${process.env[k]}`).join(" ")}\n`);
  } catch (e) {
    process.stderr.write(`configure: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
