import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { App } from "../../core/app.ts";

/**
 * Search records past the three months `search_log` keeps, one gzipped JSONL file a day under `<home>/search-archive`: the words
 * the assistant really searched with, what it was given, opened and cited are what a retrieval measure is made of
 * (docs/v2/loops/worlds.md). Kept as long as the earlier texts of materials (`materials.versions.days`).
 */
const root = (app: App) => join(app.home, "search-archive");
const DAY = /^\d{4}-\d{2}-\d{2}\.jsonl\.gz$/;

/** Rows being taken out of `search_log`, oldest first. */
export function archiveSearches(app: App, rows: readonly ({ at: string } & Record<string, unknown>)[]) {
  if (!rows.length || app.config.materials.versions.days === 0) return;
  const days = new Map<string, string[]>();
  for (const r of rows) { const day = r.at.slice(0, 10); (days.get(day) ?? days.set(day, []).get(day)!).push(JSON.stringify(r)); }
  mkdirSync(root(app), { recursive: true });
  // Gzip files put one after another are one gzip file.
  for (const [day, lines] of days) appendFileSync(join(root(app), `${day}.jsonl.gz`), gzipSync(lines.join("\n") + "\n"));
}

export const archivedDays = (app: App): string[] => (existsSync(root(app)) ? readdirSync(root(app)).filter((n) => DAY.test(n)).sort().map((n) => n.slice(0, 10)) : []);
export const archivedLines = (app: App, day: string): string[] => gunzipSync(readFileSync(join(root(app), `${day}.jsonl.gz`))).toString("utf8").split("\n").filter(Boolean);

export function pruneSearchArchive(app: App, at = Date.now()) {
  const { days } = app.config.materials.versions;
  if (days === null) return 0;
  const before = new Date(at - days * 86400_000).toISOString().slice(0, 10), gone = archivedDays(app).filter((d) => d < before);
  for (const d of gone) rmSync(join(root(app), `${d}.jsonl.gz`), { force: true });
  return gone.length;
}

export const archiveFile = (day: string) => join("search-archive", `${day}.jsonl.gz`);
/** The day's records written over, for a deletion that found some of it there (context/erasure/traces.ts). */
export function writeArchive(app: App, day: string, lines: readonly string[]) {
  const file = join(app.home, archiveFile(day));
  if (!lines.length) return rmSync(file, { force: true });
  writeFileSync(`${file}.part`, gzipSync(lines.join("\n") + "\n"));
  renameSync(`${file}.part`, file);
}
