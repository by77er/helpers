import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The dashboard is a Vite + React build (src/ui/); the Worker (src/worker.ts) serves it and everything
// else. `vite dev` runs both in workerd; `vite build` writes dist/ and the Worker config `wrangler deploy` uses.
export default defineConfig({
  plugins: [react(), cloudflare()],
  // Every asset is a file of its own, never a data: URI: the page's CSP allows fonts and scripts only from
  // its own origin (src/worker.ts).
  build: { assetsInlineLimit: 0 },
});
