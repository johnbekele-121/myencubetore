import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic" },
  test: { environment: "happy-dom", setupFiles: ["./test/setup.ts"], include: ["test/**/*.test.tsx"], css: false },
});
