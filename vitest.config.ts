import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [vue()],
  test: { include: ["test/**/*.test.ts"], environment: "node", pool: "forks", testTimeout: 20000, hookTimeout: process.env.OMEM_TEST_DATABASE ? 60_000 : 10_000 /* 外部数据库头一次要建整个库 */, setupFiles: ["test/setup.ts"], globalSetup: [process.env.OMEM_TEST_DATABASE === "mysql" ? "test/global-mysql.ts" : "test/global-postgres.ts", "test/global-setup.ts"] },
  server: { deps: { external: [/node:sqlite/] } },
});
