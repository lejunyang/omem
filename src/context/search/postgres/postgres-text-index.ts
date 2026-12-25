import type { Db } from "../../../core/db.ts";
import { postgresTextDdl, postgresTextTables } from "./postgres-text-schema.ts";
import { all, stmt, exec, withinTx } from "../../../core/db.ts";
import { postgresTextOwners, postgresTextRead, postgresTextEmpty, postgresTextMatches, postgresOrQuery } from "./postgres-text-read.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextOwner, TextIndexBackend } from "../text-index.ts";

/** PostgreSQL owns business-id keys and weighted vectors on the caller's connection. */
export class PostgresTextIndex implements TextIndexBackend {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }
  async create(kind: TextKind) { await exec(this.db, postgresTextDdl(kind)); }
  async put(kind: TextKind, records: TextRecord[]) {
    if (!records.length) return;
    await withinTx(this.db, async () => {
      const insert = stmt(this.db, `insert into ${postgresTextTables[kind]}(id,space_id,document)
      values(?,?,setweight(to_tsvector('simple', ?), 'A') || setweight(to_tsvector('simple', ?), 'D'))
      on conflict(id) do update set space_id=excluded.space_id,document=excluded.document`);
      for (const record of records) await insert.run(kind === "chunk" ? Number(record.id) : record.id, record.spaceId, record.titleTerms.join(" "), record.bodyTerms.join(" "));
    });
  }
  async remove(kind: TextKind, ids: string[]) {
    if (!ids.length) return;
    await withinTx(this.db, async () => {
      const remove = stmt(this.db, `delete from ${postgresTextTables[kind]} where id = ?`);
      for (const id of ids) await remove.run(kind === "chunk" ? Number(id) : id);
    });
  }
  async owners(kind: TextKind, after: string, limit: number, mapped: boolean): Promise<TextOwner[]> {
    return postgresTextOwners(this.db, postgresTextTables[kind], kind, after, limit, mapped);
  }
  async query<K extends TextKind>(kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
    if (postgresTextEmpty(kind, args)) return [];
    const { columns, join, filter, params, weights } = postgresTextRead(kind, args);
    const scale = Math.max(...weights) || 1;
    // ts_rank arrays are D,C,B,A; unused B/C stay zero. Keep the requested ratio.
    const rankWeights = `{${weights[1] / scale},0,0,${weights[0] / scale}}`;
    const query = postgresOrQuery(args.terms);
    const rows = await all<TextData[K] & { text_score: number }>(this.db,
      `select ${columns},ts_rank(cast(? as real[]),f.document,to_tsquery('simple', ?)) text_score
       from ${postgresTextTables[kind]} f ${join} where f.document @@ to_tsquery('simple', ?)
       ${filter} order by text_score desc,f.id asc limit ?`, rankWeights, query, query, ...params, args.limit);
    return postgresTextMatches<K>(rows);
  }
}

export { postgresOrQuery } from "./postgres-text-read.ts";
