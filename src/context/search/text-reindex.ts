import type { App } from "../../core/app.ts";
import { run, tx, type Db } from "../../core/db.ts";
import { json } from "../../core/util.ts";
import { pageExists, readPage } from "../wiki/store.ts";
import { terms } from "./tokenize.ts";
import type { TextKind, TextBatch, TextBatchResult, TextRecord, TextIndexBackend, TextOwner } from "./text-index.ts";

/** Bounded preparation shared by indexes; files are read before the write transaction. */
export async function reindexTextBatch(app: App, storage: TextIndexBackend, kind: TextKind, args: TextBatch, db: Db = app.db): Promise<TextBatchResult> {
  const prepared = await prepareTextBatch(app, storage, kind, args);
  await tx(db, () => writeTextBatch(db, storage, kind, args, prepared));
  return prepared.result;
}

/** A coordinator can prepare under its own write lock and commit its checkpoint atomically. */
export async function prepareTextBatch(app: App, storage: TextIndexBackend, kind: TextKind, args: TextBatch, lockedOwners?: TextOwner[]) {
  const limit = Math.max(1, Math.min(500, args.limit));
  const rows = lockedOwners ?? await storage.owners(kind, args.after, limit, false);
  const records: TextRecord[] = [], removed: string[] = [];
  const asks = new Map<string, string[]>();
  for (const row of rows) {
    const { id, spaceId } = row;
    if (!row.indexable) { removed.push(id); continue; }
    let title = row.title, body = row.body;
    if (kind === "page") {
      if (!pageExists(app, spaceId, row.slug!)) { removed.push(id); continue; }
      const page = await readPage(app, spaceId, row.slug!);
      const questions = page.meta.asks ?? [];
      asks.set(id, questions);
      title = `${page.meta.title} ${page.meta.summary ?? ""} ${row.slug} ${questions.join(" ")}`;
      body = page.body;
    } else if (kind === "memory") title = [title, ...json<string[]>(row.asks!, []), ...json<string[]>(row.tags!, [])].join(" ");
    records.push({ id, spaceId, titleTerms: terms(title), bodyTerms: terms(body) });
  }
  const nextCursor = rows.length ? rows.at(-1)!.id : "";
  return { records, removed, asks, result: { scanned: rows.length, indexed: records.length, nextCursor, done: rows.length === 0 } };
}

export async function writeTextBatch(db: Db, storage: TextIndexBackend, kind: TextKind, _args: TextBatch, prepared: Awaited<ReturnType<typeof prepareTextBatch>>) {
  const { records, removed, asks } = prepared;
  if (kind === "page") for (const [id, questions] of asks) await run(db, "update pages set asks=? where id=?", JSON.stringify(questions), id);
  await storage.remove(kind, removed);
  await storage.put(kind, records);
}
