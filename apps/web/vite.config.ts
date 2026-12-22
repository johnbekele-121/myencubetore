import react from "@vitejs/plugin-react";
import { defaultClientConditions } from "vite";
import { defineConfig } from "vitest/config";

const API = "http://127.0.0.1:4500";
const DEV_ORIGINS = new Set(["http://127.0.0.1:5173", "http://localhost:5173"]);

export default defineConfig({
  plugins: [react()],
  // workspace packages expose their TS sources under the "source" condition
  resolve: { conditions: ["source", ...defaultClientConditions] },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // Explicit, so a later `--host` cannot silently open the dev server to DNS rebinding or other sites.
    allowedHosts: ["127.0.0.1", "localhost"],
    cors: false,
    proxy: {
      "/v1": {
        target: API,
        // The API only accepts Host 127.0.0.1:4500 (DNS-rebinding guard) and its own Origin. Rewrite the
        // Origin only when it is this dev server; any other Origin is forwarded untouched so the API
        // refuses it (403). Sec-Fetch-Site is forwarded as sent, so cross-site requests stay refused.
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (req) => {
            const origin = req.getHeader("origin");
            if (typeof origin === "string" && DEV_ORIGINS.has(origin)) req.setHeader("origin", API);
          });
        },
      },
    },
  },
  preview: { host: "127.0.0.1", port: 4173 },
  build: { outDir: "dist", sourcemap: false, target: "es2022" },
  test: {
    environment: "happy-dom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    css: false,
  },
});
