import { seqFilter, seqMap, seqSome } from "../../../core/seq.ts";
import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { App } from "../../../core/app.ts";
import { one, openSqliteFile } from "../../../core/db.ts";
import { ERASED } from "../../../kernel/base/message-origins.ts";
import { findErased, wipedDeletions, type Deletion } from "./find.ts";

/**
 * Whole copies of the data from before a deletion (docs/v2/context/capture-privacy.md 4.3): beside the data directory,
 * inside it, and where the settings say backups go. Each is opened to read only and asked for what was deleted. They
 * are listed with what to type; nothing is deleted for the person.
 */
export type Copy = {
  path: string; at: string;
  /** Deletions with something left in its database, in its pages or in the history of those; null: could not be looked into (`problem`). */
  deletions: string[] | null; problem?: string;
  /** A backup that goes on being pulled from this device: it carries the deletions out itself. */
  device?: string; history: boolean;
};

const DATABASE = /^omem\.db(?!.*-(?:wal|shm|journal)$)/;
/** Kept by omem itself for its own work, or large and never a copy of the data. */
const SKIP = new Set(["library", "files", "repos", "runs", "accounts", "secrets", "node_modules", ".git", "logs"]);
/** The databases under a directory, and libraries kept without one (carry-out.ts). */
function under(dir: string, depth: number): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true }), out = entries.filter((e) => e.isFile() && DATABASE.test(e.name)).map((e) => join(dir, e.name));
  if (!out.length && existsSync(join(dir, "library", ".git"))) out.push(join(dir, "library"));
  if (depth) for (const e of entries) if (e.isDirectory() && !SKIP.has(e.name)) out.push(...under(join(dir, e.name), depth - 1));
  return out;
}

/** Of a database, the deletions whose materials it still has the text of. */
async function holds(file: string, deletions: readonly Deletion[]): Promise<string[]> {
  const db = openSqliteFile(file, { readOnly: true });
  try {
    return (await seqFilter(deletions, (d) => seqSome([...d.targets], async ([id, lines]) => {
      const text = (await one<{ text: string }>(db, "select text from sources where id = ?", id))?.text ?? "";
      if (!lines) return text !== "";
      const at = text.split("\n");
      return lines.some(([a, b]) => at.slice(a - 1, b).some((l) => l && !l.startsWith(ERASED)));
    }))).map((d) => d.id);
  } finally { db.close(); }
}

export async function listCopies(app: App): Promise<Copy[]> {
  const deletions = await wipedDeletions(app), beside = dirname(app.home), live = [join(app.home, "omem.db"), app.libraryDir].map((p) => resolve(p));
  const places = new Map<string, string | undefined>(readdirSync(beside).filter((n) => n.startsWith(`${basename(app.home)}.bak-`)).map((n) => [join(beside, n), undefined]));
  for (const b of app.config.backups) places.set(resolve(b.to), b.peer);
  const files = [...places].flatMap(([dir, device]) => under(dir, 2).map((path) => ({ path, device: dirname(path) === dir ? device : undefined })));
  files.push(...under(app.home, 3).filter((p) => !live.includes(resolve(p))).map((path) => ({ path, device: undefined })));
  // What a page here says to this day, because the person left it, is not something a copy gives away.
  const stands = new Set(files.length ? (await findErased(app, app.libraryDir)).left.filter((l) => l.why === "now").map((l) => `${l.deletion}\n${l.path}`) : []);
  return seqMap(files, async ({ path, device }) => {
    const name = basename(path), root = name === "library" || name === "omem.db" ? dirname(path) : path, library = join(dirname(path), "library");
    const copy: Copy = { path: root, at: statSync(path).mtime.toISOString(), deletions: null, history: false, ...(device ? { device } : {}) };
    try {
      const plan = root !== path && existsSync(join(library, ".git")) ? await findErased(app, library) : null;
      const pages = plan ? [...plan.found, ...plan.left.filter((l) => l.why === "now" && !stands.has(`${l.deletion}\n${l.path}`))].map((f) => f.deletion) : [];
      copy.history = pages.length > 0;
      copy.deletions = [...new Set([...(name === "library" ? [] : await holds(path, deletions)), ...pages])];
    } catch (e) { copy.problem = (e as Error).message; }
    return copy;
  });
}
