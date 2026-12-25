import { createWriteStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, zstdDecompressSync } from "node:zlib";
import type { SQLInputValue } from "node:sqlite";
import { dropText, getText, textPath } from "../../../kernel/base/text-store.ts";

/**
 * Frozen worlds on disk (docs/v2/loops/worlds.md §4): the rows of a few spaces at one moment, a line each, their texts
 * apart by hash and shared by every world. Rows and not a SQLite file, so that any later version of the code can build
 * its own database and put them in.
 */
export type WorldScope = {
  name: string;
  /** The spaces asked for; what is related to them comes too. */
  spaces: string[];
  /** Whose eyes: only what this account may read goes in. */
  user: string;
  /** A slice: only these directories of a Feishu knowledge base, chats and materials, and what they cite. */
  nodes?: string[]; chats?: string[]; sources?: string[];
};
export type Manifest = {
  id: string; name: string; scope: Omit<WorldScope, "name" | "user">; user: string;
  /** The last thing that had happened in the library when it was frozen. */
  at: string;
  createdAt: string;
  /** `asked` and `related` whole; of a `cited` one only the materials the others rest on and what runs are told from it. */
  spaces: { id: string; name: string; kind: string; why: "asked" | "related" | "cited" }[];
  /** The source's database version, and the omem that froze it. */
  schema: number; omem: string; commit: string | null;
  tables: Record<string, { rows: number; chars: number }>;
  library: { files: number; chars: number; /** Too large to be something a run reads. */ skipped: number };
  /** Tables this list knows and an older source does not have. */
  absent: string[];
  settings: Record<string, unknown>;
};
export type Row = Record<string, SQLInputValue>;
export type Blob = { $blob: string };
/** A row as it is stored: a long text's column holds its hash. */
export type StoredRow = Record<string, SQLInputValue | Blob>;
export type LibraryFile = { path: string; mtime: string; text: Blob; /** Not a text: the blob is its base64. */ base64?: true };

export const isBlob = (v: unknown): v is Blob => !!v && typeof v === "object" && typeof (v as Blob).$blob === "string";
export const blobsDir = (evals: string) => join(evals, "blobs");
export const cacheDir = (evals: string) => join(evals, "cache");
const worldsDir = (evals: string) => join(evals, "worlds");
export function worldDir(evals: string, id: string) {
  if (!/^w[0-9a-z]+$/.test(id)) throw new Error(`冻结库的 id 不对：${id}`);
  return join(worldsDir(evals), id);
}
export const rowsFile = (dir: string, table: string) => join(dir, "rows", `${table}.jsonl.zst`);
export const libraryFile = (dir: string) => join(dir, "library.jsonl.zst");

export function readManifest(evals: string, id: string): Manifest {
  const file = join(worldDir(evals, id), "manifest.json");
  if (!existsSync(file)) throw new Error(`没有这份冻结库：${id}`);
  return JSON.parse(readFileSync(file, "utf8")) as Manifest;
}

/** Newest first. One still being written has no manifest under its id yet. */
export function listWorlds(evals: string): Manifest[] {
  if (!existsSync(worldsDir(evals))) return [];
  return readdirSync(worldsDir(evals)).filter((id) => existsSync(join(worldsDir(evals), id, "manifest.json")) && !id.endsWith(".part"))
    .map((id) => readManifest(evals, id)).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** One zstd frame, a line at a time: a table's rows may be more than one string can hold. */
export async function writeLines(file: string, lines: Iterable<unknown> | AsyncIterable<unknown>) {
  const text = async function* () { for await (const l of lines) yield `${JSON.stringify(l)}\n`; };
  await pipeline(Readable.from(text()), createZstdCompress(), createWriteStream(file));
}

export function* eachLine<T>(file: string): Generator<T> {
  if (!existsSync(file)) return;
  const all = zstdDecompressSync(readFileSync(file));
  for (let from = 0; from < all.length;) {
    const to = all.indexOf(10, from);
    yield JSON.parse(all.toString("utf8", from, to)) as T;
    from = to + 1;
  }
}

export const readRows = <T extends object = StoredRow>(evals: string, id: string, table: string): T[] => [...eachLine<T>(rowsFile(worldDir(evals, id), table))];
/** Null when it is gone: deleted for good since (context/erasure/traces.ts). */
export const worldText = (evals: string, hash: string) => getText(blobsDir(evals), hash);

/** When the world's own files last changed: deleting something for good, or taking that back, writes them anew. */
export function worldChanged(evals: string, id: string) {
  const dir = worldDir(evals, id);
  return Math.max(...[libraryFile(dir), ...readdirSync(join(dir, "rows")).map((n) => join(dir, "rows", n))].map((f) => (existsSync(f) ? statSync(f).mtimeMs : 0)));
}

function hashesOf(dir: string, into = new Set<string>()) {
  const files = [libraryFile(dir), ...(existsSync(join(dir, "rows")) ? readdirSync(join(dir, "rows")).map((n) => join(dir, "rows", n)) : [])];
  for (const f of files) for (const row of eachLine<Record<string, unknown>>(f)) for (const v of Object.values(row)) if (isBlob(v)) into.add(v.$blob);
  return into;
}

/** Bytes on disk: its rows, and the texts it names (those another world names too are counted in both). */
export function worldSize(evals: string, id: string) {
  const dir = worldDir(evals, id), size = (f: string) => (existsSync(f) ? statSync(f).size : 0);
  return {
    rows: [libraryFile(dir), ...readdirSync(join(dir, "rows")).map((n) => join(dir, "rows", n))].reduce((n, f) => n + size(f), 0),
    texts: [...hashesOf(dir)].reduce((n, h) => n + size(join(blobsDir(evals), textPath(h))), 0),
  };
}

/** Texts no world uses: of those given, so that one being written by another process is left alone. */
export function dropUnused(evals: string, hashes: Set<string>) {
  const used = new Set<string>();
  for (const w of listWorlds(evals)) hashesOf(worldDir(evals, w.id), used);
  let texts = 0, bytes = 0;
  for (const h of hashes) {
    const file = join(blobsDir(evals), textPath(h));
    if (used.has(h) || !existsSync(file)) continue;
    bytes += statSync(file).size;
    dropText(blobsDir(evals), h);
    texts++;
  }
  return { texts, bytes };
}

/** A world, its assembled copies and the texts only it had. */
export function dropWorld(evals: string, id: string) {
  readManifest(evals, id);
  const dir = worldDir(evals, id), hashes = hashesOf(dir);
  rmSync(dir, { recursive: true, force: true });
  if (existsSync(cacheDir(evals))) for (const n of readdirSync(cacheDir(evals))) if (n.startsWith(`${id}-`)) rmSync(join(cacheDir(evals), n), { recursive: true, force: true });
  return dropUnused(evals, hashes);
}
