import { defineConfig } from "vitest/config";
import base from "./vitest.config.ts";

// Keep query plans out of the default test/**/*.test.ts suite, including CI shards.
export default defineConfig({
  ...base,
  test: { ...base.test, include: ["test/sql-plans/*.plan.ts"] },
});
