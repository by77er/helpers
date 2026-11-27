import type { Env as AppEnv } from "../src/env";

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {
      /** Keys made for this run (vitest.config.ts): Discord's interaction key and nest's identity key. */
      TEST_DISCORD_PRIVATE_KEY: string;
      TEST_NEST_PRIVATE_KEY: string;
      TEST_NEST_PUBLIC_KEY: string;
    }
  }
}

export {};
