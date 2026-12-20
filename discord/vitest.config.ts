import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Two projects:
// - `unit`: the pure parts (the gateway's state machine, formatting), in Node.
// - `worker`: the Worker and its Durable Objects in workerd with the app's bindings. nest, Discord's REST
//   API and its Gateway are fakes behind the global fetch (test/fakes.ts), which the Worker and its objects
//   share with the tests. Keys are made per run: Discord's interaction key and nest's identity key.

const hex = (b: ArrayBuffer) => Buffer.from(b).toString("hex");
const discordKey = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const nestKey = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
/** A key as JWK without Node's `alg` ("Ed25519"), which workerd refuses (it wants "EdDSA" or none). */
const jwk = async (k: CryptoKey) => {
  const { alg: _, ...rest } = (await crypto.subtle.exportKey("jwk", k)) as JsonWebKey;
  return JSON.stringify(rest);
};

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", environment: "node", include: ["test/unit/**/*.test.{ts,mjs}"] } },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            // Workers AI and Images are Cloudflare's: tests never reach them (they stub GuildDO's transcribe and
            // shrink), and CI has no account to proxy them through.
            remoteBindings: false,
            miniflare: {
              bindings: {
                NEST_CONTROL_PLANE: "https://nest.test",
                NEST_CELL: "use1",
                PUBLIC_BASE_URL: "https://bot.test",
                DISCORD_APPLICATION_ID: "100",
                // Token shapes, low in entropy.
                NEST_CLIENT_TOKEN: `nest_cli_bot_${"0".repeat(64)}`,
                NEST_WEBHOOK_SECRET: `whsec_${"1".repeat(64)}`,
                DISCORD_BOT_TOKEN: "bot-token",
                ADMIN_TOKEN: "admin-token",
                DISCORD_CLIENT_SECRET: "client-secret",
                TELEGRAM_BOT_TOKEN: "123456:tg-test-token",
                DISCORD_PUBLIC_KEY: hex((await crypto.subtle.exportKey("raw", discordKey.publicKey)) as ArrayBuffer),
                TEST_DISCORD_PRIVATE_KEY: await jwk(discordKey.privateKey),
                TEST_NEST_PRIVATE_KEY: await jwk(nestKey.privateKey),
                TEST_NEST_PUBLIC_KEY: await jwk(nestKey.publicKey),
              },
            },
          }),
        ],
        test: { name: "worker", include: ["test/worker/**/*.test.ts"], setupFiles: ["test/worker/setup.ts"], testTimeout: 15_000 },
      },
    ],
  },
});
