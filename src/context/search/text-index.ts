import type { App } from "../../core/app.ts";
import { HttpError } from "../../core/util.ts";
import { dbBackend } from "../../core/db.ts";
import { SQLiteTextIndex } from "./sqlite-text-index.ts";
import { postgresTextSwitch } from "./postgres/postgres-text-switch.ts";
import { reindexTextBatch } from "./text-reindex.ts";
import { readProcess, SearchTimeout } from "./read-process.ts";
import { searchStage } from "./trace.ts";
import type { ClassRule } from "../../kernel/modules/context-classes.ts";

export type TextKind = "chunk" | "page" | "memory" | "requirement";
/** An original a search may read through a share entry (sources/shared/search.ts); set by search() only. */
export type EntrySource = { originalId: string; entryId: string };
export type TextRecord = { id: string; spaceId: string; titleTerms: string[]; bodyTerms: string[] };
/** Structured filters only; callers keep their existing post-candidate permission checks. */
export type TextVisibility = {
  excludeSpaces?: string[];
  sourceKinds?: string[];
  sourceIds?: string[];
  includeIgnored?: boolean;
  includeHistory?: boolean;
  excludeIds?: string[];
  ignoreRunId?: string;
  asOf?: string;
  /** Chunks only: originals readable through a share entry, searched besides `spaces` (none of the rest of their space). */
  entrySources?: EntrySource[];
  /**
   * Closed subclasses to leave out before the limit (search/context-off.ts): for chunks, rules on the source's
   * kind and uri; for pages, on the page's kind and slug. Absent while every kind is on.
   */
  excludeClasses?: readonly ClassRule[];
};
export type TextQuery = { terms: string[]; spaces?: string[]; limit: number; visibility?: TextVisibility; weights?: [number, number] };
export type TextData = {
  chunk: { id: number; space_id: string; title: string; path: string; source_id: string; uri: string; kind: string; stitle: string; line_start: number; line_end: number; text: string; attention: string | null; hash: string };
  page: { id: string; space_id: string; slug: string; title: string; summary: string; body: string; asks: string };
  memory: { id: string; space_id: string; kind: string; subject: string; content: string; status: string; asks: string };
  requirement: { id: string; space_id: string; kind: string; title: string; body: string; acceptance: string };
};
export type TextMatch<K extends TextKind> = { id: string; rank: number; score: number; data: TextData[K] };
export type TextBatch = { job: "full"; after: string; limit: number };
export type TextBatchResult = { scanned: number; indexed: number; nextCursor: string; done: boolean };
/** Backend preparation data; neither the coordinator nor callers see storage row numbers. */
export type TextOwner = { id: string; spaceId: string; title: string; body: string; indexable: boolean; slug?: string; asks?: string; tags?: string };
export interface TextIndexBackend {
  create(kind: TextKind): unknown;
  put(kind: TextKind, records: TextRecord[]): unknown;
  remove(kind: TextKind, ids: string[]): unknown;
  query<K extends TextKind>(kind: K, args: TextQuery): TextMatch<K>[] | Promise<TextMatch<K>[]>;
  owners(kind: TextKind, after: string, limit: number, mapped: boolean): TextOwner[] | Promise<TextOwner[]>;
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
  if (dbBackend(app.db) === "mysql") {
    const unavailable = (): never => { throw new HttpError(409, "MySQL 还没接上全文检索"); };
    // 普通写入只保存原文。显式查询和重建都要把原因告诉调用方。
    return { create() {}, put() {}, remove() {}, query: unavailable, reindex: unavailable, rebuild: unavailable };
  }
  let index = indexes.get(app);
  if (!index) {
    // PostgreSQL: the coordinator writes the active and the building ranking, and queries the active one
    // (search/postgres-text.ts selects the ranking at start and rebuilds in the background).
    const storage: TextIndexBackend = dbBackend(app.db) === "postgres" ? await postgresTextSwitch(app) : new SQLiteTextIndex(app.db);
    index = {
      create: async kind => await storage.create(kind),
      put: async (kind, records) => await storage.put(kind, records),
      remove: async (kind, ids) => await storage.remove(kind, ids),
      query: async (kind, args) => await storage.query(kind, args),
      reindex: (kind, args) => reindexTextBatch(app, storage, kind, args),
      async rebuild(kind) {
        let after = "";
        for (;;) {
          const batch = await reindexTextBatch(app, storage, kind, { job: "full", after, limit: 100 });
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

/** Preserve the search lane, deadline and diagnostics without exposing SQL to callers. */
export async function queryText<K extends TextKind>(app: App, stage: string, kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
  try { return await searchStage(stage, () => readProcess(app).request<TextMatch<K>[]>({ op: "text-query", kind, args, stage })); }
  catch (e) { if (e instanceof SearchTimeout) return []; throw e; }
}
