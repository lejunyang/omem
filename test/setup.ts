// Pull tests and the CLI children they launch never write to the user's system keyring.
process.env.OMEM_SYNC_MEMORY_ONLY = "1";

// Repositories the tests create themselves (execFileSync("git", …)) must not start fsmonitor daemons either.
import { disableGitFsmonitor } from "../src/core/git.ts";

disableGitFsmonitor();

if (process.env.OMEM_TEST_DATABASE === "mysql") {
  const { beforeEach } = await import("vitest");
  const { mysqlTest } = await import("./mysql-test-db.ts");
  beforeEach(mysqlTest);
}

// Whatever Doubao CLI this machine has installed must not change which path the tests take.
import { ignoreInstalledDoubaoForTests } from "../src/adapters/backends/doubao/doubao-cli.ts";
ignoreInstalledDoubaoForTests();

// OMEM_TEST_PG_DEBUG=<directory>: record which SQL failed on PostgreSQL in which test (test/postgres-debug.ts).
if (process.env.OMEM_TEST_PG_DEBUG) await import("./postgres-debug.ts");

// What the service does in the background goes on for a moment after a test has closed its database: that much is not a failure.
const theirs = process.listeners("unhandledRejection");
process.removeAllListeners("unhandledRejection");
process.on("unhandledRejection", (error, promise) => {
  if ((error as { code?: string } | null)?.code === "ERR_INVALID_STATE" && /database is not open/.test((error as Error).message)) return;
  for (const told of theirs) told(error, promise);
});
