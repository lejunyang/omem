import { deserialize, serialize } from "node:v8";
import { exec, one, run, type Db } from "../../../core/db.ts";
import { firstBatch } from "./batches.ts";

/** Rewrites can refer to a row anywhere in the stream. Keep the indexes and
 * merged chats on the same encrypted pages, never in SQLite's temp schema. */
export async function createMappings(db: Db) {
  await exec(db, `create table pull_mappings(pos integer primary key, kind text not null, k not null, v blob not null, unique(kind,k));
    create index pull_mappings_order on pull_mappings(kind,pos);
    create table pull_pairs(table_name text not null, remote_key text not null, local_key text not null);
    create table pull_moves(id text not null, destination text not null)`);
}

/** Values are serialized locally, only after validating and decoding the wire
 * records. A small cache handles repeated identifiers and adjacent chat lines. */
export function mapping<K extends string | number, V>(db: Db, kind: string) {
  const cache = new Map<K, V | undefined>();
  let bytes = 0, min = Infinity, max = 0, populated = false;
  function remember(key: K, value: V | undefined, size: number) {
    cache.delete(key);
    size += typeof key === "string" ? key.length * 2 : 8;
    if (size > 256 * 1024) return;
    if (bytes + size > 256 * 1024 || cache.size >= 512) {
      cache.clear();
      bytes = 0;
    }
    bytes += size;
    cache.set(key, value);
  }
  async function get(key: K): Promise<V | undefined> {
    // Most values in an event are text, not an identifier.
    if (typeof key === "string" && (key.length < min || key.length > max)) return;
    if (cache.has(key)) return cache.get(key);
    const row = await one<{ v: Buffer }>(db, "select v from pull_mappings where kind=? and k=?", kind, key);
    const value = row && deserialize(row.v) as V;
    remember(key, value, row?.v.length ?? 0);
    return value;
  }
  async function set(key: K, value: V) {
    const data = serialize(value);
    await run(db, "insert into pull_mappings(kind,k,v) values(?,?,?) on conflict(kind,k) do update set v=excluded.v", kind, key, data);
    populated = true;
    if (typeof key === "string") {
      min = Math.min(min, key.length);
      max = Math.max(max, key.length);
    }
    remember(key, value, data.length);
  }
  async function* entries(): AsyncGenerator<[K, V]> {
    // Callers can change an existing value between batches.
    for (let last = 0; ; ) {
      const rows = await firstBatch(db, "select pos,k,v from pull_mappings where kind=? and pos>? order by pos limit 256", kind, last);
      if (!rows.length) return;
      for (const row of rows) yield [row.k as K, deserialize(row.v as Uint8Array)];
      last = Number(rows.at(-1)!.pos);
    }
  }
  return { get, set, entries, get populated() { return populated; } };
}

// A single long chat can have more lines than fit in the cache. Read only
// the pages a citation spans. Shared entries point at the original's pages.
const LINE_PAGE = 4096;
export function chatLines(db: Db) {
  const pages = mapping<string, Uint32Array>(db, "chat-lines");
  const entries = mapping<string, string>(db, "entry-lines");
  const pageKey = (id: string, offset: number) => id + "/" + Math.floor(offset / LINE_PAGE);
  return {
    get populated() { return pages.populated; },
    async set(id: string, lines: number[]) {
      for (let offset = 0; offset < lines.length; offset += LINE_PAGE)
        await pages.set(pageKey(id, offset), Uint32Array.from(lines.slice(offset, offset + LINE_PAGE)));
    },
    async link(entry: string, source: string) {
      if (pages.populated && await pages.get(pageKey(source, 0))) await entries.set(entry, source);
    },
    async range(id: string, start: number, end: number): Promise<[number, number] | undefined> {
      if (!pages.populated || !id || !Number.isSafeInteger(start) || start < 1 || end < start) return;
      const source = await entries.get(id) ?? id;
      let low = Infinity, high = -Infinity;
      for (let offset = start - 1; offset < end;) {
        const page = await pages.get(pageKey(source, offset));
        if (!page) break;
        const from = offset % LINE_PAGE;
        const stop = Math.min(page.length, from + end - offset);
        for (let i = from; i < stop; i++) {
          low = Math.min(low, page[i]);
          high = Math.max(high, page[i]);
        }
        if (page.length < LINE_PAGE) break;
        offset += stop - from;
      }
      return Number.isFinite(low) ? [low, high] : undefined;
    },
  };
}
