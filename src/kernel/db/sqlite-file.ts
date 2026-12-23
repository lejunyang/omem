import { openSqliteFile, sqliteExec, sqliteOne, all, type Db } from "../../core/db.ts";

/** File inspection uses a separate read-only connection, with no migrations. */
export function sqliteReadOnlyQuery(path: string, sql: string) {
  const db = openSqliteFile(path, { readOnly: true });
  try { return all(db, sql).slice(0, 500); }
  finally { db.close(); }
}

/** `pragma user_version` of a database file, without opening it for writing or migrating it. */
export function sqliteFileVersion(path: string): number {
  const db = openSqliteFile(path, { readOnly: true });
  try { return Number(sqliteOne<{ user_version: number }>(db, "pragma user_version")!.user_version); }
  finally { db.close(); }
}

export function sqliteFreeBytes(db: Db): number {
  return Number(sqliteOne<{ freelist_count: number }>(db, "pragma freelist_count")!.freelist_count)
    * Number(sqliteOne<{ page_size: number }>(db, "pragma page_size")!.page_size);
}

export function sqliteCompact(db: Db): void {
  sqliteExec(db, "vacuum");
  sqliteCheckpoint(db, "truncate");
}

/** What `pragma wal_checkpoint` answers: busy 1 when it could not finish, frames in the WAL, frames copied into the database. */
export type CheckpointResult = { busy: number; log: number; checkpointed: number };
/**
 * One WAL checkpoint. Passive copies what it can without waiting for anyone; truncate waits (up to the
 * connection's busy timeout) for writers and readers, then empties the WAL file.
 */
export function sqliteCheckpoint(db: Db, mode: "passive" | "truncate"): CheckpointResult {
  const row = mode === "truncate"
    ? sqliteOne<CheckpointResult>(db, "pragma wal_checkpoint(truncate)")
    : sqliteOne<CheckpointResult>(db, "pragma wal_checkpoint(passive)");
  return { busy: Number(row?.busy ?? 0), log: Number(row?.log ?? 0), checkpointed: Number(row?.checkpointed ?? 0) };
}
