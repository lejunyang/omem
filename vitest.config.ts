import { fileURLToPath } from "node:url";
import { normalizePath } from "vite";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

const legacyCardsTest = normalizePath(fileURLToPath(new URL("./test/adapters/channels/lark/legacy-cards/intake-meetings.test.ts", import.meta.url)));

export default defineConfig({
  plugins: [vue()],
  test: { include: ["test/**/*.test.ts"], environment: "node", pool: "forks", poolMatchGlobs: [[legacyCardsTest, "threads"]], testTimeout: 20000, setupFiles: ["test/setup.ts"], globalSetup: ["test/global-postgres.ts", "test/global-setup.ts"] },
  server: { deps: { external: [/node:sqlite/] } },
});
