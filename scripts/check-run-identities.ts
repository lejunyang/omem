// Third-phase acceptance probe. Start the API on an empty test home without a
// worker: no queued job executes and no configured account or agent is needed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteTestApp } from "../test/helpers.ts";
import { inspectRunIdentities } from "../test/kernel/run-identity-cases.ts";

const args = process.argv.slice(2);
if (args.some(a => a !== "--check")) throw new Error("用法为 node scripts/check-run-identities.ts [--check]");
const home = mkdtempSync(join(tmpdir(), "omem-test-identities-"));
try {
  const app = await sqliteTestApp(home);
  try {
    const entries = await inspectRunIdentities(app);
    for (const { label, ok, userId, resolved, scope } of entries) {
      console.log(`${ok ? "通过" : "待修"}  ${label}  user_id=${userId}  runUser=${resolved}  scope=${JSON.stringify(scope)}`);
    }
    if (args.includes("--check") && entries.some(e => !e.ok)) process.exitCode = 1;
  } finally { app.db.close(); }
} finally { rmSync(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 }); }
