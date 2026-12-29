import { seqFilter } from "../../core/seq.ts";
import { existsSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { App } from "../../core/app.ts";
import { json } from "../../core/util.ts";
import { getText, storedIn, textPath } from "../../kernel/base/text-store.ts";
import { cleanWorlds, incomingFiles } from "./incoming-files.ts";
import type { SweepContext } from "./traces.ts";

/**
 * Frozen worlds kept in the data directory (loops/improve/worlds/, docs/v2/loops/worlds.md §4). They are compressed, so a
 * look through the files as they are sees nothing: the texts are gone through by hash, then the rows, and the assembled
 * copies, which are made again from those, go. A world without a text takes that material for one that is not there.
 */
const BLOBS = join("evals", "blobs"), WORLDS = join("evals", "worlds"), CACHE = join("evals", "cache");
/** The directories of `evals/` this file goes through. */
export const WORLD_DIRS: ReadonlySet<string> = new Set([BLOBS, WORLDS, CACHE]);
/** How many bytes of rows, and how many files of a copy, are taken at once; a page goes on for so many milliseconds. */
const PAGE = 1024 * 1024, FILES = 100, MOMENT = 100;
const PARTS = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

/** Where to go on: a part of the texts, a place in a table's rows, or the assembled copies. */
type At = [step: "blobs", part: string] | [step: "rows", file: string, byte: number] | [step: "cache"];

type Page = { found: number; after: At | null };
/** One page, as much as a moment allows: how many things were found in it, and where the next one starts (null: that was the last). */
export async function worldsPage(app: App, c: SweepContext, after: unknown[] | null, hits: number): Promise<Page> {
  const incoming = incomingFiles.get(app);
  if (incoming) return cleanWorlds(incoming, c, hits);
  if (!existsSync(join(app.home, "evals"))) return { found: 0, after: null };
  const until = performance.now() + MOMENT;
  let found = 0, at = (after ?? ["blobs", ""]) as At | null;
  while (at && performance.now() < until) {
    const page = await step(app, c, at, hits + found);
    found += page.found;
    at = page.after;
  }
  return { found, after: at };
}

async function step(app: App, c: SweepContext, at: At, hits: number): Promise<Page> {
  if (at[0] === "cache") return { found: 0, after: dropAssembled(app) ? null : at };
  if (at[0] === "rows") return rowsPage(app, c, at[1], at[2], hits);
  const part = PARTS.find((p) => p > at[1] && existsSync(join(app.home, BLOBS, p)));
  return part === undefined ? { found: 0, after: nextRows(app, "", hits) } : { found: (await seqFilter(storedIn(join(app.home, BLOBS), part), (h) => dropBlob(app, c, h, false))).length, after: ["blobs", part] };
}

async function dropBlob(app: App, c: SweepContext, hash: string, close: boolean) {
  const text = getText(join(app.home, BLOBS), hash);
  if (text === null || !c.sole.find(text, close).length) return false;
  await c.hold.file(join(BLOBS, textPath(hash)));
  return true;
}

/** The first table's rows after `file`; the assembled copies when there are no more and something was found. */
function nextRows(app: App, file: string, hits: number): At | null {
  const root = join(app.home, WORLDS);
  const files = existsSync(root) ? readdirSync(root).flatMap((w) => (existsSync(join(root, w, "rows")) ? readdirSync(join(root, w, "rows")).map((t) => join(WORLDS, w, "rows", t)) : [])).sort() : [];
  const next = files.find((f) => f > file);
  return next ? ["rows", next, 0] : hits ? ["cache"] : null;
}

type Line = { id?: unknown; source_id?: unknown; text?: { $blob?: string } };
async function rowsPage(app: App, c: SweepContext, file: string, from: number, hits: number): Promise<Page> {
  const full = join(app.home, file);
  if (!existsSync(full)) return { found: 0, after: nextRows(app, file, hits) };
  const sources = file.endsWith(`${join("rows", "sources")}.jsonl.zst`), all = zstdDecompressSync(readFileSync(full)), page: string[] = [];
  let found = 0, to = from;
  while (to < all.length && to - from < PAGE) {
    const end = all.indexOf(10, to) + 1, line = all.toString("utf8", to, end - 1);
    to = end;
    const row = json<Line>(line, {}), of = String(sources ? row.id : row.source_id), related = c.sources.has(of);
    if (c.sources.get(of)) {
      // The material itself: its row goes, and its text by the rule for what is known to be from it.
      if (row.text?.$blob) await dropBlob(app, c, row.text.$blob, true);
      found++;
      continue;
    }
    const next = await (related ? c.all : c.sole).scrubStored(line, related);
    if (next !== null) found++;
    page.push(`${next ?? line}\n`);
  }
  if (!found) return { found, after: to < all.length ? ["rows", file, to] : nextRows(app, file, hits) };
  const left = Buffer.from(page.join(""));
  await c.hold.file(file);
  writeFileSync(full, zstdCompressSync(Buffer.concat([all.subarray(0, from), left, all.subarray(to)])));
  return { found, after: to < all.length ? ["rows", file, from + left.length] : nextRows(app, file, hits + found) };
}

/** Some hundred files at a time: a copy has the whole library in it. Whether none is left. */
function dropAssembled(app: App): boolean {
  let left = FILES;
  const drop = (dir: string): boolean => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!drop(join(dir, e.name))) return false; continue; }
      if (!left--) return false;
      rmSync(join(dir, e.name), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    rmdirSync(dir);
    return true;
  };
  const root = join(app.home, CACHE);
  return !existsSync(root) || drop(root);
}
