import { tx, type Db } from "../../core/db.ts";
import { terms } from "./tokenize.ts";
import type { TextKind, TextBatch, TextBatchResult, TextIndexBackend, TextOwner } from "./text-index.ts";

/** 一批一批地重建，每批一个事务。 */
export async function reindexTextBatch(db: Db, storage: TextIndexBackend, kind: TextKind, args: TextBatch): Promise<TextBatchResult> {
  const prepared = await prepareTextBatch(storage, kind, args);
  await tx(db, () => writeTextBatch(storage, kind, prepared));
  return prepared.result;
}

/** A coordinator can prepare under its own write lock and commit its checkpoint atomically. */
export async function prepareTextBatch(storage: TextIndexBackend, kind: TextKind, args: TextBatch) {
  const rows: TextOwner[] = await storage.owners(kind, args.after, Math.max(1, Math.min(500, args.limit)));
  const records = rows.filter(r => r.indexable).map(r => ({ id: r.id, spaceId: r.spaceId, titleTerms: terms(r.title), bodyTerms: terms(r.body) }));
  return { records, removed: rows.filter(r => !r.indexable).map(r => r.id),
    result: { scanned: rows.length, indexed: records.length, nextCursor: rows.at(-1)?.id ?? "", done: rows.length === 0 } };
}

export async function writeTextBatch(storage: TextIndexBackend, kind: TextKind, { records, removed }: Awaited<ReturnType<typeof prepareTextBatch>>) {
  await storage.remove(kind, removed);
  await storage.put(kind, records);
}
