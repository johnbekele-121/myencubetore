import { defineConfig } from "vitest/config";

// "source" export condition lets workspace packages resolve to their TS sources without a build.
export default defineConfig({
  test: { env: { NODE_ENV: "test" } },
  resolve: { conditions: ["source"] },
  ssr: { resolve: { conditions: ["source"] } },
});
