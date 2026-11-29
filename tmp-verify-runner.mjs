import { startVitest } from "vitest/node";

const files = [
  "test/operation-rules-api.test.ts",
  "test/browser-bridge-lark-host.test.ts",
  "test/browser-bridge-gate.test.ts",
  "test/browser-bridge-tools.test.ts",
];
await startVitest(
  "test",
  files,
  {
    run: true,
    environment: "node",
    pool: "forks",
    testTimeout: 20000,
    setupFiles: ["./test/setup.ts"],
    server: { deps: { external: [/node:sqlite/] } },
  },
  { configFile: false, cacheDir: "/tmp/vitest-verify-cache2" },
);
