import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": fileURLToPath(
        new URL("./tests/cloudflare-workers-shim.ts", import.meta.url),
      ),
    },
  },
  test: {
    server: {
      deps: {
        inline: ["@cloudflare/workers-oauth-provider"],
      },
    },
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
    },
    include: ["tests/**/*.test.ts"],
    testTimeout: 10_000,
  },
});
