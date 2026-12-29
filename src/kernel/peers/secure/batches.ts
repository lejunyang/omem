import { all, iterate, type Db, type SqlParams, type SqlRow } from "../../../core/db.ts";

// Limit both narrow event rows and batches with long text. One large row travels
// alone. Also stay below SQLite's bind parameter limit when a table has many columns.
export const BATCH_BYTES = 512 * 1024;
const BATCH_ROWS = 256;
export const BATCH_PARAMS = 8192;
export const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';

export async function columns(db: Db, table: string) {
  return (await all<{ name: string }>(db, "select name from pragma_table_info(?)", table)).map(c => c.name);
}

export async function* rowBatches(db: Db, sql: string, ...params: SqlParams) {
  let batch: SqlRow[] = [], bytes = 0, binds = 0;
  for await (const row of iterate(db, sql, ...params)) {
    const values = Object.values(row);
    let size = 0;
    for (const v of values) size += typeof v === "string" ? Buffer.byteLength(v) : v instanceof Uint8Array ? v.byteLength : 8;
    if (batch.length && (bytes + size > BATCH_BYTES || binds + values.length > BATCH_PARAMS)) {
      yield batch;
      batch = [];
      bytes = binds = 0;
    }
    batch.push(row);
    bytes += size;
    binds += values.length;
    if (batch.length === BATCH_ROWS || bytes >= BATCH_BYTES || binds >= BATCH_PARAMS) {
      yield batch;
      batch = [];
      bytes = binds = 0;
    }
  }
  if (batch.length) yield batch;
}

/** Finish the read cursor before the caller modifies this same database. */
export async function firstBatch(db: Db, sql: string, ...params: SqlParams) {
  for await (const rows of rowBatches(db, sql, ...params)) return rows;
  return [];
}

/** Pass a batch as bound values. The other connection needs neither the scratch
 * file nor its key. Column names come only from the local schema or our queries. */
export function placeholders(count: number, width: number) {
  const value = "(" + Array(width).fill("?").join(",") + ")";
  return "values " + Array(count).fill(value).join(",");
}

export function valuesFor(rows: SqlRow[], columns: string[]) {
  const fields = "(" + columns.map(quote).join(",") + ")";
  const values = placeholders(rows.length, columns.length);
  return { fields, values, params: rows.flatMap(row => columns.map(c => row[c])) };
}
