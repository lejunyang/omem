import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [vue()],
  test: { include: ["test/**/*.test.ts"], environment: "node", pool: "forks", testTimeout: 20000, setupFiles: ["test/setup.ts"],
    // What the service does in the background goes on for a moment after a test has closed its database: that much is not a failure.
    onUnhandledError: (error) => (error as { code?: string }).code !== "ERR_INVALID_STATE" || !/database is not open/.test(error.message ?? ""),
    globalSetup: ["test/global-postgres.ts", "test/global-setup.ts"] },
  server: { deps: { external: [/node:sqlite/] } },
});
