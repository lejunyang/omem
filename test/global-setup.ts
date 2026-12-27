// One temporary root per test run: every mkdtemp(tmpdir()) of the tests, and of whatever they start,
// lands below it, and the whole root goes away when the run ends. Tests used to leave their homes,
// repositories and snapshots in the system temp directory, a few hundred directories per run.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const PREFIX = "omem-tests-";
/** A root nobody added to for this long belongs to a run that was killed before it could clean up. */
const STALE_MS = 6 * 3600_000;

function remove(dir: string) {
  try { rmSync(dir, { recursive: true, force: true }); return; } catch { /* a read-only directory inside */ }
  try {
    if (process.platform !== "win32") execFileSync("chmod", ["-R", "u+rwx", dir], { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  } catch { /* still held by something: the next run tries again */ }
}

export default function setup() {
  const base = tmpdir();
  for (const name of readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(base, name);
    try { if (Date.now() - statSync(dir).mtimeMs > STALE_MS) remove(dir); } catch { /* gone meanwhile */ }
  }
  const root = mkdtempSync(join(base, PREFIX));
  // Workers are forked after this and inherit it; os.tmpdir() reads these.
  for (const name of process.platform === "win32" ? ["TEMP", "TMP"] : ["TMPDIR"]) process.env[name] = root;
  process.env.OMEM_TEST_ROOT = root;
  // Every process a test starts (search readers, the CLI, a service) loads the TypeScript sources again: Node
  // keeps what it compiled here, or a reader needs over four of its five seconds on a busy machine to start.
  process.env.NODE_COMPILE_CACHE ??= join(root, "compile-cache");
  // Past its time a query comes back empty, and the test fails on that instead of on what it checks. Still
  // under a test's own 20 seconds, so one that really hangs says which part of the search did not finish.
  process.env.OMEM_READ_WAIT_MS ??= "15000";
  placeholderAgent(root);
  return () => remove(root);
}

/**
 * Many tests prepare a run without naming a backend, so profileFor() takes the first one installed on the
 * machine: on a developer's machine that is whatever Agent they have, on a CI runner there is none and
 * those tests fail with “没有可用的 Agent”. A `claude` that only says it is a placeholder goes last on
 * PATH, so a machine without any Agent still finds Claude Code (CLI) and one with an Agent keeps using
 * it. `codex-acp` too: a key's backend (`codex@<key>`) and `/跟进 codex` take the built-in Codex entry,
 * whose command a developer's machine usually has. Nothing should run them: a test that starts a real
 * Agent uses test/fake-acp-agent.ts.
 */
function placeholderAgent(root: string) {
  const bin = join(root, "placeholder-agent-bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "codex-acp"]) {
    const say = `placeholder ${name} for omem tests: no Agent is installed on this machine`;
    if (process.platform === "win32") writeFileSync(join(bin, name + ".cmd"), `@echo ${say} 1>&2\r\n@exit /b 1\r\n`);
    else writeFileSync(join(bin, name), `#!/bin/sh\necho "${say}" >&2\nexit 1\n`, { mode: 0o755 });
  }
  process.env.PATH = [process.env.PATH, bin].filter(Boolean).join(delimiter);
}
