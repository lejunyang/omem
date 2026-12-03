// One temporary root per test run: every mkdtemp(tmpdir()) of the tests, and of whatever they start,
// lands below it, and the whole root goes away when the run ends. Tests used to leave their homes,
// repositories and snapshots in the system temp directory, a few hundred directories per run.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  return () => remove(root);
}
