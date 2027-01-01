import { availableParallelism } from "node:os";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [vue()],
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    pool: "forks",
    maxWorkers: Math.min(16, Math.max(1, availableParallelism() - 1)),
    poolOptions: { forks: { execArgv: ["--import", new URL("./test/worker-parent.ts", import.meta.url).href] } },
    server: { deps: { external: [/node:sqlite/] } },
    testTimeout: 20000,
    hookTimeout: process.env.OMEM_TEST_DATABASE ? 60_000 : 10_000, // 外部数据库头一次要建整个库
    setupFiles: ["test/setup.ts"],
    globalSetup: [process.env.OMEM_TEST_DATABASE === "mysql" ? "test/global-mysql.ts" : "test/global-postgres.ts", "test/global-setup.ts"],
  },
});
