import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [vue()],
  test: { include: ["test/**/*.test.ts"], environment: "node", pool: "forks", testTimeout: 20000, setupFiles: ["test/setup.ts"], globalSetup: [process.env.OMEM_TEST_DATABASE === "mysql" ? "test/global-mysql.ts" : "test/global-postgres.ts", "test/global-setup.ts"] },
  server: { deps: { external: [/node:sqlite/] } },
});
