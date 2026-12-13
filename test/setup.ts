import "../src/loops/rules/channel-events.ts";

// Repositories the tests create themselves (execFileSync("git", …)) must not start fsmonitor daemons either.
import { disableGitFsmonitor } from "../src/core/git.ts";

disableGitFsmonitor();

// Whatever Doubao CLI this machine has installed must not change which path the tests take.
import { ignoreInstalledDoubaoForTests } from "../src/adapters/backends/doubao/doubao-cli.ts";
ignoreInstalledDoubaoForTests();

// OMEM_TEST_PG_DEBUG=<directory>: record which SQL failed on PostgreSQL in which test (test/postgres-debug.ts).
if (process.env.OMEM_TEST_PG_DEBUG) await import("./postgres-debug.ts");
