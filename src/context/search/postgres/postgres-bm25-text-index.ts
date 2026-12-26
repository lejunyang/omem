import type { Db } from "../../../core/db.ts";
import { bm25Ddl, bm25Tables, bm25Shard, bm25Term } from "./postgres-bm25-schema.ts";
import { all, one, run, exec, withinTx } from "../../../core/db.ts";
import { postgresTextOwners, postgresTextRead, postgresTextEmpty, postgresTextMatches } from "./postgres-text-read.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextOwner, TextIndexBackend } from "../text-index.ts";

/** Pure SQL BM25; each shard commits postings and statistics in the same transaction. */
export class PostgresBm25TextIndex implements TextIndexBackend {
  readonly db: Db;
  readonly statistics: "maintained" | "computed";
  constructor(db: Db, statistics: "maintained" | "computed" = "maintained") { this.db = db; this.statistics = statistics; }
  async create(kind: TextKind) { await exec(this.db, bm25Ddl(kind)); }
  async put(kind: TextKind, records: TextRecord[]) {
    if (!records.length) return;
    const t = bm25Tables[kind];
    await withinTx(this.db, async () => {
      await this.lock(kind, records.map(record => record.id));
      for (const record of records) {
        await this.erase(kind, record.id);
        const id = kind === "chunk" ? Number(record.id) : record.id, shard = bm25Shard(String(id));
        const frequencies = new Map<string, [number, number]>();
        [record.titleTerms, record.bodyTerms].forEach((field, column) => {
          for (const word of field) {
            const term = bm25Term(word), tf = frequencies.get(term) ?? [0, 0];
            tf[column]++; frequencies.set(term, tf);
          }
        });
        await run(this.db, `insert into ${t}(id,space_id,title_length,body_length) values(?,?,?,?)`, id, record.spaceId, record.titleTerms.length, record.bodyTerms.length);
        if (frequencies.size) {
          const rows = [...frequencies].map(([term, tf]) => [term, id, ...tf]);
          // Bound protocol parameters and the number of cached INSERT shapes for long pages.
          for (let offset = 0; offset < rows.length; offset += 500) {
            const batch = rows.slice(offset, offset + 500);
            await run(this.db, `insert into ${t}_terms(term,id,title_tf,body_tf) values ${batch.map(() => "(?,?,?,?)").join(",")}`, ...batch.flat());
          }
          await run(this.db, `insert into ${t}_df(term,shard,documents) select term,?,1 from ${t}_terms where id=?
            on conflict(term,shard) do update set documents=${t}_df.documents+1`, shard, id);
        }
        await run(this.db, `update ${t}_stats set documents=documents+1,total_length=total_length+? where shard=?`, record.titleTerms.length + record.bodyTerms.length, shard);
      }
    });
  }
  private async lock(kind: TextKind, ids: string[]) {
    const shards = [...new Set(ids.map(id => bm25Shard(kind === "chunk" ? String(Number(id)) : id)))].sort((a,b)=>a-b);
    // A stable lock order also handles batches spanning several shards without deadlocks.
    await all(this.db, `select shard from ${bm25Tables[kind]}_stats where shard in (${shards.map(() => "?").join(",")}) order by shard for update`, ...shards);
  }
  private async erase(kind: TextKind, key: string) {
    const t = bm25Tables[kind], id = kind === "chunk" ? Number(key) : key, shard = bm25Shard(String(id));
    const old = await one<{ title_length: number; body_length: number }>(this.db, `select title_length,body_length from ${t} where id=?`, id);
    if (!old) return;
    await run(this.db, `update ${t}_df set documents=documents-1 where shard=? and term in (select term from ${t}_terms where id=?)`, shard, id);
    await run(this.db, `delete from ${t}_df where shard=? and documents=0 and term in (select term from ${t}_terms where id=?)`, shard, id);
    await run(this.db, `delete from ${t}_terms where id=?`, id);
    await run(this.db, `delete from ${t} where id=?`, id);
    await run(this.db, `update ${t}_stats set documents=documents-1,total_length=total_length-? where shard=?`, old.title_length + old.body_length, shard);
  }
  async remove(kind: TextKind, ids: string[]) {
    if (!ids.length) return;
    await withinTx(this.db, async () => {
      await this.lock(kind, ids);
      for (const id of ids) await this.erase(kind, id);
    });
  }
  async owners(kind: TextKind, after: string, limit: number, mapped: boolean): Promise<TextOwner[]> {
    return postgresTextOwners(this.db, bm25Tables[kind], kind, after, limit, mapped);
  }
  async query<K extends TextKind>(kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
    if (postgresTextEmpty(kind, args)) return [];
    const { columns, join, filter, params, weights } = postgresTextRead(kind, args);
    const t = bm25Tables[kind];
    const terms = [...new Set(args.terms.map(bm25Term))];
    const placeholders = terms.map(() => "?").join(",");
    // FTS5 combines weighted field frequencies, but normalizes by the unweighted total length.
    // Its Robertson IDF floors ubiquitous terms at 1e-6; k1=1.2 and b=0.75 are fixed.
    const corpus = this.statistics === "maintained"
      ? `select cast(sum(documents) as bigint) n,cast(sum(total_length) as double precision)/nullif(sum(documents),0) avgdl from ${t}_stats`
      : `select count(*) n,cast(avg(title_length+body_length) as double precision) avgdl from ${t}`;
    const df = this.statistics === "maintained"
      ? `select term,cast(sum(documents) as bigint) df from ${t}_df where term in (${placeholders}) group by term`
      : `select term,count(*) df from ${t}_terms where term in (${placeholders}) group by term`;
    const rows = await all<TextData[K] & { text_score: number }>(this.db,
      `with corpus as (${corpus}), frequencies as (${df}),
       matched as (select p.id, p.title_tf * cast(? as double precision) + p.body_tf * cast(? as double precision) tf,
         case when c.n > 2*d.df then ln((cast(c.n as double precision)-d.df+0.5)/(d.df+0.5)) else 0.000001 end idf,
         1.2*(0.25+0.75*(f.title_length+f.body_length)/nullif(c.avgdl,0)) norm
         from ${t}_terms p join frequencies d on d.term=p.term join ${t} f on f.id=p.id cross join corpus c),
       scores as (select id,cast(sum(idf*tf*2.2/(tf+norm)) as double precision) text_score from matched group by id)
       select ${columns},f.text_score from scores f ${join} where 1=1
       ${filter} order by text_score desc,f.id asc limit ?`, ...terms, ...weights, ...params, args.limit);
    return postgresTextMatches<K>(rows);
  }
}
