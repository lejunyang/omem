import type { App } from "../../core/app.ts";
import { MysqlTextIndex } from "./mysql/mysql-text-index.ts";
import { dbBackend } from "../../core/db.ts";
import { SQLiteTextIndex } from "./sqlite-text-index.ts";
import { postgresTextSwitch } from "./postgres/postgres-text-switch.ts";
import type { ClassRule } from "../../kernel/modules/context-classes.ts";
import { reindexTextBatch } from "./text-reindex.ts";

/** 材料的片段，和其余内容的行（rows/）。 */
export const textKinds = ["chunk", "row"] as const;
export type TextKind = (typeof textKinds)[number];
/** An original a search may read through a share entry (sources/shared/search.ts); set by search() only. */
export type EntrySource = { originalId: string; entryId: string };
export type TextRecord = { id: string; spaceId: string; titleTerms: string[]; bodyTerms: string[] };
/** Structured filters only; callers keep their existing post-candidate permission checks. */
export type TextVisibility = {
  excludeSpaces?: string[];
  sourceKinds?: string[];
  sourceIds?: string[];
  includeIgnored?: boolean;
  /** Rows only: these kinds, the ones no longer in force too, and only items this read-only query lists (column id). */
  rowKinds?: readonly string[];
  rowParts?: readonly string[];
  history?: boolean;
  among?: { sql: string; params: (string | number)[] };
  /** Chunks only: originals readable through a share entry, searched besides `spaces` (none of the rest of their space). */
  entrySources?: EntrySource[];
  /**
   * Chunks only: closed subclasses to leave out before the limit (search/context-off.ts), by rules on the source's
   * kind and uri. Absent while every kind is on.
   */
  excludeClasses?: readonly ClassRule[];
};
export type TextQuery = { terms: string[]; spaces?: string[]; limit: number; visibility?: TextVisibility; weights?: [number, number] };
export type TextData = {
  chunk: { id: number; space_id: string; title: string; path: string; source_id: string; uri: string; kind: string; stitle: string; line_start: number; line_end: number; text: string; attention: string | null; hash: string };
  row: { id: number; kind: string; item: string; part: string; space_id: string; place: string | null };
};
export type TextMatch<K extends TextKind> = { id: string; rank: number; score: number; data: TextData[K] };
export type TextBatch = { after: string; limit: number };
export type TextBatchResult = { scanned: number; indexed: number; nextCursor: string; done: boolean };
export type TextOwner = { id: string; spaceId: string; title: string; body: string; indexable: boolean };
export interface TextIndexBackend {
  create(kind: TextKind): unknown;
  put(kind: TextKind, records: TextRecord[]): unknown;
  remove(kind: TextKind, ids: string[]): unknown;
  query<K extends TextKind>(kind: K, args: TextQuery): TextMatch<K>[] | Promise<TextMatch<K>[]>;
  owners(kind: TextKind, after: string, limit: number): TextOwner[] | Promise<TextOwner[]>;
}
export interface TextIndex {
  create(kind: TextKind): unknown;
  put(kind: TextKind, records: TextRecord[]): unknown;
  remove(kind: TextKind, ids: string[]): unknown;
  query<K extends TextKind>(kind: K, args: TextQuery): TextMatch<K>[] | Promise<TextMatch<K>[]>;
  rebuild(kind: TextKind): Promise<void>;
  reindex(kind: TextKind, args: TextBatch): TextBatchResult | Promise<TextBatchResult>;
}

const indexes = new WeakMap<App, TextIndex>();
export async function textIndex(app: App): Promise<TextIndex> {
  let index = indexes.get(app);
  if (!index) {
    // PostgreSQL: the coordinator writes the active and the building ranking, and queries the active one
    // (search/postgres-text.ts selects the ranking at start and rebuilds in the background).
    const backend = dbBackend(app.db);
    const storage: TextIndexBackend = backend === "postgres" ? await postgresTextSwitch(app)
      : backend === "mysql" ? new MysqlTextIndex(app.db) : new SQLiteTextIndex(app.db);
    index = {
      create: async kind => await storage.create(kind),
      put: async (kind, records) => await storage.put(kind, records),
      remove: async (kind, ids) => await storage.remove(kind, ids),
      query: async (kind, args) => await storage.query(kind, args),
      reindex: (kind, args) => reindexTextBatch(app.db, storage, kind, args),
      async rebuild(kind) {
        let after = "";
        for (;;) {
          const batch = await reindexTextBatch(app.db, storage, kind, { after, limit: 100 });
          if (batch.done) return;
          after = batch.nextCursor;
          await new Promise<void>(resolve => setImmediate(resolve));
        }
      },
    };
    indexes.set(app, index);
  }
  return index;
}
