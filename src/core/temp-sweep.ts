// Temporary directories this program made and did not get to remove: a snapshot being built, an
// upload being unpacked, a document being exported when the service was restarted or killed. Each
// caller removes its own directory when it is done, so what is still there a day later has no owner.
import { readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `omem-<what>-<six characters from mkdtemp>`: the shape every temporary directory of ours has. */
const OURS = /^omem-[a-z][a-z0-9-]*-[A-Za-z0-9]{6}$/;
/** Nothing here works on one directory for a day. */
export const TEMP_STALE_MS = 24 * 3600_000;

/** Removes them; resolves to how many went. Never throws, and never blocks the main thread on a large temp directory. */
export async function sweepTemp(base = tmpdir(), now = Date.now()): Promise<number> {
  let removed = 0;
  const uid = process.getuid?.();
  let names: string[];
  try { names = await readdir(base); } catch { return 0; }
  for (const name of names) {
    if (!OURS.test(name)) continue;
    const dir = join(base, name);
    try {
      const s = await stat(dir);
      if (!s.isDirectory() || now - s.mtimeMs < TEMP_STALE_MS || (uid !== undefined && s.uid !== uid)) continue;
      await rm(dir, { recursive: true, force: true });
      removed++;
    } catch { /* gone meanwhile, or not ours to remove */ }
  }
  return removed;
}
