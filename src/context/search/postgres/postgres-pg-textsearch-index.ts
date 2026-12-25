import type { Db } from "../../../core/db.ts";
import { all, exec, stmt, withinTx } from "../../../core/db.ts";
import { pgTextsearchDdl, pgTextsearchTables } from "./postgres-pg-textsearch-schema.ts";
import { postgresTextOwners, postgresTextRead, postgresTextEmpty, postgresTextMatches, postgresOrQuery } from "./postgres-text-read.ts";
import type { TextIndexBackend, TextKind, TextRecord, TextOwner, TextQuery, TextMatch, TextData } from "../text-index.ts";

/** Enabled for auto only after the public slow-query comparison has passed. */
export const PG_TEXTSEARCH_SLOW_QUERIES_RESOLVED = true;

/** pg_textsearch ranks a single combined field; explicit field weights use standalone scores. */
export class PostgresPgTextsearchIndex implements TextIndexBackend {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }
  async create(kind: TextKind) { await exec(this.db, pgTextsearchDdl(kind)); }
  async put(kind: TextKind, records: TextRecord[]) {
    if (!records.length) return;
    await withinTx(this.db, async () => {
      const insert = stmt(this.db, `insert into ${pgTextsearchTables[kind]}(id,space_id,content,title_chars) values(?,?,?,?)
        on conflict(id) do update set space_id=excluded.space_id,content=excluded.content,title_chars=excluded.title_chars`);
      for (const record of records) {
        const title = record.titleTerms.join(" ");
        await insert.run(kind === "chunk" ? Number(record.id) : record.id, record.spaceId, title + " " + record.bodyTerms.join(" "), [...title].length);
      }
    });
  }
  async remove(kind: TextKind, ids: string[]) {
    if (!ids.length) return;
    await withinTx(this.db, async () => {
      const remove = stmt(this.db, `delete from ${pgTextsearchTables[kind]} where id=?`);
      for (const id of ids) await remove.run(kind === "chunk" ? Number(id) : id);
    });
  }
  async owners(kind: TextKind, after: string, limit: number, mapped: boolean): Promise<TextOwner[]> {
    return postgresTextOwners(this.db, pgTextsearchTables[kind], kind, after, limit, mapped);
  }
  async query<K extends TextKind>(kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
    if (postgresTextEmpty(kind, args)) return [];
    const { sql, params } = this.queryPlan(kind, args);
    return withinTx(this.db, async () => {
      // The extension's text @@ operator rechecks with the connection's text configuration.
      await exec(this.db, "set local default_text_search_config='simple'");
      const rows = await all<TextData[K] & { text_score: number }>(this.db, sql, ...params);
      return postgresTextMatches<K>(rows.map(row => ({ ...row, text_score: 0 - row.text_score })));
    });
  }
  /** Same SQL is used by EXPLAIN in the public evaluation. */
  queryPlan(kind: TextKind, args: TextQuery) {
    const { columns, join, filter, params } = postgresTextRead(kind, args), table = pgTextsearchTables[kind];
    const query = args.terms.join(" "), boolean = postgresOrQuery(args.terms), index = `${table}_idx`;
    let score = `f.content <@> to_bm25query(?, '${index}')`;
    let scoring: (string | number)[] = [query];
    if (args.weights) {
      // The extension has no weighted-field API. Sum two corpus-based field scores on explicit requests.
      const scale = Math.max(...args.weights) || 1;
      score = `(cast(? as double precision)*(left(f.content,f.title_chars) <@> to_bm25query(?, '${index}')) +
        cast(? as double precision)*(substring(f.content from f.title_chars+2) <@> to_bm25query(?, '${index}')))`;
      scoring = [args.weights[0] / scale, query, args.weights[1] / scale, query];
    }
    return { sql: `select ${columns},${score} text_score from ${table} f ${join}
      where f.content @@ to_tsquery('simple', ?) ${filter} order by text_score,f.id limit ?`,
      params: [...scoring, boolean, ...params, args.limit] };
  }
}
