import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globalSetup: "tests/build-cli.ts",
    // Many tests start real processes, which can be slow on a busy machine.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    alias: {
      greenly: fileURLToPath(new URL("./src/index.ts", import.meta.url)),
    },
  },
});
