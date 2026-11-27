#!/usr/bin/env node
// Write the deployment's vars into wrangler.jsonc from the environment (a GitHub environment's variables in
// the deploy workflow), keeping the file's comments and everything else: NEST_CONTROL_PLANE, NEST_CELL,
// PUBLIC_BASE_URL, DISCORD_APPLICATION_ID. One left unset keeps wrangler.jsonc's value; the result must hold
// no placeholder (an example URL, an all-zero application id), or nothing is written.

import { readFileSync, writeFileSync } from "node:fs";
import { wranglerVars } from "./nest-client.mjs";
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
  let out = text;
  for (const k of VARS) {
    const re = new RegExp(`("${k}"\\s*:\\s*)"((?:[^"\\\\]|\\\\.)*)"`);
    const m = re.exec(out);
    if (!m) throw new Error(`wrangler.jsonc has no ${k} in its vars`);
    const given = env[k] ? (k === "PUBLIC_BASE_URL" || k === "NEST_CONTROL_PLANE" ? env[k].replace(/\/+$/, "") : env[k]) : null;
    const v = given ?? JSON.parse(`"${m[2]}"`);
    if (!CHECKS[k](v)) throw new Error(`${k} isn't valid: ${v}`);
    if (/example\.(com|workers\.dev)/.test(v) || /^0+$/.test(v)) throw new Error(`${k} is still a placeholder (${v}): set the GitHub environment's ${k} variable, or wrangler.jsonc`);
    if (given !== null) out = out.replace(re, (_, head) => `${head}${JSON.stringify(v)}`);
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const file = join(dirname(fileURLToPath(import.meta.url)), "..", "wrangler.jsonc");
  try {
    const out = configure(readFileSync(file, "utf8"), process.env);
    writeFileSync(file, out);
    const vars = wranglerVars(out);
    process.stderr.write(`wrangler.jsonc: ${VARS.map((k) => `${k}=${vars[k]}${process.env[k] ? " (from the environment)" : ""}`).join(" ")}\n`);
  } catch (e) {
    process.stderr.write(`configure: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
