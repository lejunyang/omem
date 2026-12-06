/** pg_textsearch is only available to this experiment, on an owned PG 17+ instance. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { withPostgres, type PgInstance } from "./sql-pg-check.ts";
import { PostgresDriver } from "../src/core/sql-driver/index.ts";
import { sqlDriverDb, all, run, exec, withinTx, type Db } from "../src/core/db.ts";
import { PostgresTextIndex, postgresOrQuery } from "../src/search/postgres-text-index.ts";
import { levelSql } from "../src/sources/attention.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch } from "../src/search/text-index.ts";

export async function withPgTextsearch<T>(runtime: string, fn: (db: Db, pg: PgInstance) => Promise<T>): Promise<T> {
  const bin = resolve(runtime, "bin");
  const tools = { initdb: join(bin, "initdb"), pg_ctl: join(bin, "pg_ctl"), psql: join(bin, "psql") };
  return withPostgres(tools, async pg => {
    await pg.psql("alter system set shared_preload_libraries='pg_textsearch'", true);
    execFileSync(tools.pg_ctl, ["-D", join(pg.dir, "data"), "-l", join(pg.dir, "server.log"), "-m", "fast", "-w", "restart"], { stdio: "pipe", timeout: 30000 });
    await pg.psql(readFileSync(new URL("../schema/postgres/compat.sql", import.meta.url), "utf8") + "\n" +
      readFileSync(new URL("../schema/postgres/baseline.sql", import.meta.url), "utf8") + "\ncreate extension pg_textsearch; set default_text_search_config='simple';", true);
    const driver = new PostgresDriver({ dir: process.env.OMEM_SQL_DRIVER_DIR!, connection: { host: pg.dir, user: "postgres", database: "postgres", statement_timeout: 20000 }, deadlineMillis: 30000 });
    try {
      const db = sqlDriverDb(driver);
      exec(db, "set default_text_search_config='simple'; set max_parallel_maintenance_workers=0;");
      return await fn(db, pg);
    } finally { driver.close(); }
  });
}

/** One text column approximates title frequency weights by repetition; length also grows. */
export class PgTextsearchIndex extends PostgresTextIndex {
  readonly titleCopies: number;
  constructor(db: Db, titleCopies = 4) { super(db); this.titleCopies = titleCopies; }
  override create(kind: TextKind) {
    if (kind !== "chunk") throw new Error("扩展实验只测片段");
    exec(this.db, "create table pg_bm25(id bigint primary key,space_id text not null,content text not null);");
  }
  build() { exec(this.db, "create index pg_bm25_idx on pg_bm25 using bm25(content) with(text_config='simple',k1=1.2,b=0.75);"); }
  override put(kind: TextKind, records: TextRecord[]) {
    if (kind !== "chunk") throw new Error("扩展实验只测片段");
    withinTx(this.db, () => {
      for (const r of records) run(this.db, "insert into pg_bm25(id,space_id,content) values(?,?,?) on conflict(id) do update set space_id=excluded.space_id,content=excluded.content",
        Number(r.id), r.spaceId, [...Array.from({ length: this.titleCopies }, () => r.titleTerms.join(" ")), r.bodyTerms.join(" ")].join(" "));
    });
  }
  override remove(kind: TextKind, ids: string[]) {
    if (kind !== "chunk") throw new Error("扩展实验只测片段");
    withinTx(this.db, () => { for (const id of ids) run(this.db, "delete from pg_bm25 where id=?", Number(id)); });
  }
  override query<K extends TextKind>(kind: K, args: TextQuery): TextMatch<K>[] {
    if (kind !== "chunk" || !args.terms.length || args.spaces?.length === 0) return [];
    const v = args.visibility ?? {}, params: (string | number)[] = [], filters: string[] = ["s.deleted_at is null"];
    if (args.spaces?.length) { filters.push(`c.space_id in (${args.spaces.map(() => "?").join(",")})`); params.push(...args.spaces); }
    else if (v.excludeSpaces?.length) { filters.push(`c.space_id not in (${v.excludeSpaces.map(() => "?").join(",")})`); params.push(...v.excludeSpaces); }
    if (v.sourceKinds?.length) { filters.push(`s.kind in (${v.sourceKinds.map(() => "?").join(",")})`); params.push(...v.sourceKinds); }
    if (v.sourceIds) { filters.push("c.source_id in (select value from json_array_elements_text(cast(? as json)) as ids(value))"); params.push(JSON.stringify(v.sourceIds)); }
    if (!v.includeIgnored) filters.push(`coalesce(${levelSql()}, '') != 'ignore'`);
    const rows = all<TextData["chunk"] & { text_score: number }>(this.db,
      `select c.id,c.space_id,c.title,c.path,c.source_id,s.uri,s.kind,s.title stitle,c.line_start,c.line_end,c.text,${levelSql()} attention,s.hash,
       f.content <@> to_bm25query(?, 'pg_bm25_idx') text_score
       from pg_bm25 f join chunks c on c.id=f.id join sources s on s.id=c.source_id
       where f.content @@ to_tsquery('simple', ?) and ${filters.join(" and ")}
       order by text_score asc,f.id asc limit ?`, args.terms.join(" "), postgresOrQuery(args.terms), ...params, args.limit);
    return rows.map(({ text_score, ...data }, rank) => ({ id: String(data.id), rank, score: -text_score, data: data as unknown as TextData[K] }));
  }
}
