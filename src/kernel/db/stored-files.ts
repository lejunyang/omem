import { existsSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";

/**
 * Stored originals (files/<hash>.<ext>) are referenced by name everywhere: Feishu message
 * resources, `meta.original`, `meta.media`, `omem-file:` links in source text. Compressing a
 * file (media.ts) never rewrites those references; it records `original → file` in
 * `file_variants`, and everything that opens a stored file goes through here.
 *
 * The original wins while it is still on disk (compressed but not yet deleted).
 */
export async function storedName(app: App, name: string): Promise<string | null> {
  if (existsSync(join(app.filesDir, name))) return name;
  const v = (await one<{ file: string }>(app.db, "select file from file_variants where original = ? and status = 'done'", name))?.file;
  return v && existsSync(join(app.filesDir, v)) ? v : null;
}

/** Path of what a stored name opens to, or null when neither the original nor a compressed copy is there. */
export async function storedPath(app: App, name: string): Promise<string | null> {
  const n = await storedName(app, name);
  return n ? join(app.filesDir, n) : null;
}

export const hasStoredFile = async (app: App, name: string) => await storedName(app, name) !== null;

/**
 * What landed in files/ (keepOriginal) since media.ts's auto compression last looked: it looks only
 * then, and only at these names. `all`: which files is not known (a start, or too many to hold), so
 * the whole folder is read once; with a hundred thousand files that is most of a second of the
 * main thread, which is why the names are kept.
 */
const MAX_NAMES = 5000;
let everything = true;
const names = new Set<string>();
export function markStoredFileAdded(name?: string) {
  if (!name || names.size >= MAX_NAMES) { everything = true; names.clear(); }
  else if (!everything) names.add(name);
}
export function takeStoredFileAdded(): { all: boolean; names: string[] } | null {
  if (!everything && !names.size) return null;
  const out = { all: everything, names: [...names] };
  everything = false;
  names.clear();
  return out;
}
