import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** Every file under a directory, by its path in it. `skip`: names at the top left out. */
export function filesUnder(root: string, skip: readonly string[] = [], dir = ""): string[] {
  if (!existsSync(join(root, dir))) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const path = dir ? `${dir}/${e.name}` : e.name;
    return !dir && skip.includes(e.name) ? [] : e.isDirectory() ? filesUnder(root, [], path) : [path];
  });
}
/** What is in them: path → hash. */
export const contents = (root: string, skip: readonly string[] = []) => new Map(filesUnder(root, skip).sort().map((p) => [p, createHash("sha256").update(readFileSync(join(root, p))).digest("hex")]));
/** The first path that is not the same in both; undefined when they are alike. */
export const differs = (a: Map<string, string>, b: Map<string, string>) => [...a.keys(), ...b.keys()].find((p) => a.get(p) !== b.get(p));

/** In place whole or not at all, and on the disk before anything that counts on it. */
export function place(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  const tmp = `${to}.placing`;
  rmSync(tmp, { force: true });
  copyFileSync(from, tmp);
  chmodSync(tmp, 0o600); // Git's own objects are read-only, and could not be flushed
  const fd = openSync(tmp, "r+");
  try { fsyncSync(fd); } finally { closeSync(fd); }
  chmodSync(tmp, statSync(from).mode);
  // One that is there but wrong: Windows does not put a file over a read-only one.
  if (existsSync(to)) chmodSync(to, 0o600);
  renameSync(tmp, to);
}
