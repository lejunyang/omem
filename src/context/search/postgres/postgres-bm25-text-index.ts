import type { SQLInputValue } from "node:sqlite";
import type { Db } from "../../../core/db.ts";
import { bm25Ddl, bm25Tables, bm25Shard, bm25Term } from "./postgres-bm25-schema.ts";
import { all, run, exec, withinTx } from "../../../core/db.ts";
import { postgresTextOwners, postgresTextRead, postgresTextEmpty, postgresTextMatches, TEXT_SET } from "./postgres-text-read.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextIndexBackend } from "../text-index.ts";

/** Records written together. */
const BATCH = 200;
const ID_SET = `(select cast(value as bigint) from ${TEXT_SET} ids)`;

/** Pure SQL BM25; each shard commits postings and statistics in the same transaction. */
export class PostgresBm25TextIndex implements TextIndexBackend {
  readonly db: Db;
  readonly statistics: "maintained" | "computed";
  constructor(db: Db, statistics: "maintained" | "computed" = "maintained") { this.db = db; this.statistics = statistics; }
  async create(kind: TextKind) { await exec(this.db, bm25Ddl(kind)); }
  async put(kind: TextKind, records: TextRecord[]) {
    const last = new Map(records.map(record => [record.id, record]));
    await this.replace(kind, [...last.keys()], last);
  }
  async remove(kind: TextKind, ids: string[]) { await this.replace(kind, ids, new Map()); }
  /**
   * What these ids had goes, and their records come in. What a batch changes in the counts is added up and written
   * once: updated again in the same transaction, a row takes its update through every earlier version of itself,
   * and one chat can have ten thousand segments.
   */
  private async replace(kind: TextKind, ids: string[], records: Map<string, TextRecord>) {
    if (!ids.length) return;
    const t = bm25Tables[kind];
    await withinTx(this.db, async () => {
      await this.lock(kind, ids);
      for (let from = 0; from < ids.length; from += BATCH) {
        const batch = ids.slice(from, from + BATCH), keys = JSON.stringify(batch.map(Number));
        const changes = new Map<number, { documents: number; words: number; terms: Map<string, number> }>();
        const count = (id: number, sign: number, words: number, terms: Iterable<string>) => {
          const shard = bm25Shard(String(id)), at = changes.get(shard) ?? { documents: 0, words: 0, terms: new Map<string, number>() };
          changes.set(shard, at);
          at.documents += sign; at.words += sign * words;
          for (const term of terms) at.terms.set(term, (at.terms.get(term) ?? 0) + sign);
        };
        const had = new Map((await all<{ id: number; words: number }>(this.db, `select id,title_length+body_length words from ${t} where id in ${ID_SET}`, keys))
          .map(({ id, words }) => [id, { words, terms: [] as string[] }]));
        if (had.size) {
          for (const { id, term } of await all<{ id: number; term: string }>(this.db, `select id,term from ${t}_terms where id in ${ID_SET}`, keys)) had.get(id)!.terms.push(term);
          for (const [id, { words, terms }] of had) count(id, -1, words, terms);
          await run(this.db, `delete from ${t}_terms where id in ${ID_SET}`, keys);
          await run(this.db, `delete from ${t} where id in ${ID_SET}`, keys);
        }
        const rows: SQLInputValue[][] = [], postings: SQLInputValue[][] = [];
        for (const key of batch) {
          const record = records.get(key), id = Number(key);
          if (!record) continue;
          const frequencies = new Map<string, [number, number]>();
          [record.titleTerms, record.bodyTerms].forEach((field, column) => {
            for (const word of field) {
              const term = bm25Term(word), tf = frequencies.get(term) ?? [0, 0];
              tf[column]++; frequencies.set(term, tf);
            }
          });
          rows.push([id, record.spaceId, record.titleTerms.length, record.bodyTerms.length]);
          for (const [term, tf] of frequencies) postings.push([term, id, ...tf]);
          count(id, 1, record.titleTerms.length + record.bodyTerms.length, frequencies.keys());
        }
        await this.insert(`${t}(id,space_id,title_length,body_length)`, rows);
        await this.insert(`${t}_terms(term,id,title_tf,body_tf)`, postings);
        await this.insert(`${t}_df(term,shard,documents)`, [...changes].flatMap(([shard, { terms }]) => [...terms].filter(([, n]) => n).map(([term, n]) => [term, shard, n])),
          ` on conflict(term,shard) do update set documents=${t}_df.documents+excluded.documents`);
        for (const [shard, { documents, words, terms }] of changes) {
          const fewer = [...terms].filter(([, n]) => n < 0).map(([term]) => term);
          // Word by word in the statement. Given as one list, a table PostgreSQL has not counted yet has each word compared with every row.
          for (let from = 0; from < fewer.length; from += 500) {
            const some = fewer.slice(from, from + 500);
            await run(this.db, `delete from ${t}_df where shard=? and documents=0 and term in (${some.map(() => "?").join(",")})`, shard, ...some);
          }
          if (documents || words) await run(this.db, `update ${t}_stats set documents=documents+?,total_length=total_length+? where shard=?`, documents, words, shard);
        }
      }
    });
  }
  private async insert(into: string, rows: SQLInputValue[][], rest = "") {
    // Bound protocol parameters and the number of cached INSERT shapes for long pages.
    for (let from = 0; from < rows.length; from += 500) {
      const some = rows.slice(from, from + 500), marks = `(${some[0].map(() => "?").join(",")})`;
      await run(this.db, `insert into ${into} values ${some.map(() => marks).join(",")}${rest}`, ...some.flat());
    }
  }
  private async lock(kind: TextKind, ids: string[]) {
    const shards = [...new Set(ids.map(id => bm25Shard(String(Number(id)))))].sort((a,b)=>a-b);
    // A stable lock order also handles batches spanning several shards without deadlocks.
    await all(this.db, `select shard from ${bm25Tables[kind]}_stats where shard in (${shards.map(() => "?").join(",")}) order by shard for update`, ...shards);
  }
  owners(kind: TextKind, after: string, limit: number) { return postgresTextOwners(this.db, kind, after, limit); }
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
