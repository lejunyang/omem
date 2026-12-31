import { closeSync, existsSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { HttpError, sha256 } from "../../../core/util.ts";

export type Snapshot = { text: string; revision: string; updatedAt: string; mode: number };
export const pageConflict = () => new HttpError(409, "页面已变化或缺少基准修订。请重读当前页面，核对路径并合并改动后再保存。");

/** Read the file itself. An editor can change it before the index catches up. */
export function snapshot(file: string, id: string): Snapshot | null {
  let fd;
  try { fd = openSync(file, "r"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    const before = fstatSync(fd, { bigint: true });
    const text = readFileSync(fd, "utf8");
    const after = fstatSync(fd, { bigint: true });
    if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size) throw pageConflict();
    // Replacing or recreating a page with identical text also invalidates a draft.
    const stamp = [id, after.dev, after.ino, after.birthtimeNs, after.ctimeNs, after.mtimeNs, text].join("\0");
    return { revision: "p" + sha256(stamp).slice(0, 32), text, updatedAt: new Date(Number(after.mtimeMs)).toISOString(), mode: Number(after.mode & 0o777n) };
  } finally { closeSync(fd); }
}

export function requireRevision(current: Snapshot | null, base: string | null | undefined) {
  if ((current?.revision ?? null) !== (base ?? null)) throw pageConflict();
}

/** Called in the same database turn as the checks. No await between the last disk check and installation. */
export function installPage(file: string, id: string, before: Snapshot | null, text: string) {
  if (!before) {
    try { writeFileSync(file, text, { flag: "wx" }); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw pageConflict();
      throw e;
    }
  } else {
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, text, { flag: "wx", mode: before.mode });
      requireRevision(snapshot(file, id), before.revision);
      renameSync(tmp, file);
    } finally { if (existsSync(tmp)) rmSync(tmp); }
  }
  const saved = snapshot(file, id);
  if (!saved || saved.text !== text) throw pageConflict();
  return saved;
}
