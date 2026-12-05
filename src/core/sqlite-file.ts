import { openSqliteFile, sqliteExec, sqliteOne, all, type Db } from "./db.ts";

/** File inspection uses a separate read-only connection, with no migrations. */
export function sqliteReadOnlyQuery(path: string, sql: string) {
  const db = openSqliteFile(path, { readOnly: true });
  try { return all(db, sql).slice(0, 500); }
  finally { db.close(); }
}

export function sqliteFreeBytes(db: Db): number {
  return Number(sqliteOne<{ freelist_count: number }>(db, "pragma freelist_count")!.freelist_count)
    * Number(sqliteOne<{ page_size: number }>(db, "pragma page_size")!.page_size);
}

export function sqliteCompact(db: Db): void {
  sqliteExec(db, "vacuum");
  sqliteExec(db, "pragma wal_checkpoint(truncate)");
}
