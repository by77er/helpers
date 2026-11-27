// The deployed Worker: `vite build` sets import.meta.env.DEV to false, which turns the page's security
// headers on (src/worker.ts). Vitest's default is true.
import { vi } from "vitest";

vi.stubEnv("DEV", false);
