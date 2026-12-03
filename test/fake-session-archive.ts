import { appendFileSync, existsSync } from "node:fs";

const [log, sessionId] = process.argv.slice(2);
// Like Codex-family CLIs for a session already archived or never saved.
if (process.env.FAKE_ARCHIVE_GONE === "1") { console.error(`Error: failed to archive session: thread/archive failed: no rollout found for thread id ${sessionId} (code -32600)`); process.exit(1); }
if (process.env.FAKE_ARCHIVE_FAIL === "1" || (process.env.FAKE_ARCHIVE_FAIL_FILE && existsSync(process.env.FAKE_ARCHIVE_FAIL_FILE))) process.exit(1);
appendFileSync(log, sessionId + "\n");
