import { existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const TTL = 30 * 60_000;
export const sshCache = (home: string) => join(home, "tmp", "pull-ssh");

/** Only ciphertext at unpredictable names. The standalone SSH exporter can
 * run without a resident service, so it also does the sweep on every call. */
export function sweepSsh(home: string) {
  const dir = sshCache(home);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return;
  for (const file of readdirSync(dir)) {
    if (!/^[a-f0-9]{32}\.(enc|building)$/.test(file)) continue;
    const path = join(dir, file);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry?.isFile() && Date.now() - entry.mtimeMs >= TTL) rmSync(path, { force: true });
  }
}
