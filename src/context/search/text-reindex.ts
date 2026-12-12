import type { App } from "../../core/app.ts";
import { run, tx, type Db } from "../../core/db.ts";
import { json } from "../../core/util.ts";
import { pageExists, readPage } from "../wiki/store.ts";
import { terms } from "./tokenize.ts";
import type { TextKind, TextBatch, TextBatchResult, TextRecord, TextIndexBackend, TextOwner } from "./text-index.ts";

/** Bounded preparation shared by indexes; files are read before the write transaction. */
export function reindexTextBatch(app: App, storage: TextIndexBackend, kind: TextKind, args: TextBatch, db: Db = app.db): TextBatchResult {
  const prepared = prepareTextBatch(app, storage, kind, args);
  tx(db, () => writeTextBatch(db, storage, kind, args, prepared));
  return prepared.result;
}

/** A coordinator can prepare under its own write lock and commit its checkpoint atomically. */
export function prepareTextBatch(app: App, storage: TextIndexBackend, kind: TextKind, args: TextBatch, lockedOwners?: TextOwner[]) {
  const limit = Math.max(1, Math.min(500, args.limit));
  const upgrade = args.job === "asks-upgrade";
  if (upgrade && kind !== "page" && kind !== "memory") throw new Error("asks-upgrade only indexes pages and memories");
  const rows = lockedOwners ?? storage.owners(kind, args.after, limit, upgrade);
  const records: TextRecord[] = [], removed: string[] = [];
  const asks = new Map<string, string[]>();
  for (const row of rows) {
    const { id, spaceId } = row;
    if (!row.indexable) { removed.push(id); continue; }
    let title = row.title, body = row.body;
    if (kind === "page") {
      if (!pageExists(app, spaceId, row.slug!)) { if (!upgrade) removed.push(id); continue; }
      const page = readPage(app, spaceId, row.slug!);
      const questions = page.meta.asks ?? [];
      asks.set(id, questions);
      title = `${page.meta.title} ${page.meta.summary ?? ""} ${row.slug} ${questions.join(" ")}`;
      body = page.body;
    } else if (kind === "memory") title = [title, ...json<string[]>(row.asks!, []), ...json<string[]>(row.tags!, [])].join(" ");
    records.push({ id, spaceId, titleTerms: terms(title), bodyTerms: terms(body) });
  }
  const nextCursor = rows.length ? rows.at(-1)!.id : "";
  return { rows, records, removed, asks, result: { scanned: rows.length, indexed: records.length, nextCursor, done: rows.length === 0 } };
}

export function writeTextBatch(db: Db, storage: TextIndexBackend, kind: TextKind, args: TextBatch, prepared: ReturnType<typeof prepareTextBatch>) {
  const { rows, records, removed, asks } = prepared;
  const { nextCursor } = prepared.result;
  const upgrade = args.job === "asks-upgrade";
  if (kind === "page") for (const [id, questions] of asks) run(db, "update pages set asks=? where id=?", JSON.stringify(questions), id);
  if (upgrade && kind === "memory") for (const { id } of rows) run(db, "update memories set asks=asks where id=?", id);
  storage.remove(kind, removed);
  storage.put(kind, records);
  if (upgrade) {
    if (kind === "page") run(db, "update kv set value=? where key='asks_fts_cursor'", JSON.stringify(rows.length ? { kind, after: nextCursor } : { kind: "memory", after: "" }));
    else if (rows.length) run(db, "update kv set value=? where key='asks_fts_cursor'", JSON.stringify({ kind, after: nextCursor }));
    else run(db, "delete from kv where key='asks_fts_cursor'");
  }
}
