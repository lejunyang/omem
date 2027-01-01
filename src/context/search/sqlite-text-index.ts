import type { App } from "../../core/app.ts";
import { all, iterate, one, run, exec, withinTx } from "../../core/db.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextIndexBackend } from "./text-index.ts";
import { textEmpty, textMatches, textOwners, textRead } from "./sql/text-read.ts";

/** A set of ids read from one JSON array parameter (source ids, ids left out, the originals a share entry opens). */
const ID_SET = "(select value from json_each(?))";

/** How many of the best passages are read back at first for each one wanted, and at most at a time. */
const AHEAD = 4, MOST = 50_000;

/** Up to this many passages in the named spaces, only those are ranked (`within`). */
const FEW = 800_000;

type Database = App["db"];
const tables = { chunk: "chunks_fts", row: "rows_fts" } as const;

/** SQLite owns the contentless tables; a passage's and a row's own integer key is the row number. No transaction is added here. */
export class SQLiteTextIndex implements TextIndexBackend {
  readonly db: Database;
  constructor(db: Database) { this.db = db; }
  async create(kind: TextKind) {
    await exec(this.db, `create virtual table if not exists ${tables[kind]} using fts5(title,body, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2")`);
  }
  async put(kind: TextKind, records: TextRecord[]) {
    if (!records.length) return;
    await withinTx(this.db, async () => {
      await this.remove(kind, records.map((r) => r.id));
      await run(this.db, `insert into ${tables[kind]}(rowid,title,body) select json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]') from json_each(?)`,
        JSON.stringify([...new Map(records.map((r) => [Number(r.id), [Number(r.id), r.titleTerms.join(" "), r.bodyTerms.join(" ")]])).values()]));
    });
  }
  // In one statement: dropping an index takes out hundreds of thousands of rows.
  async remove(kind: TextKind, ids: string[]) {
    if (ids.length) await run(this.db, `delete from ${tables[kind]} where rowid in ${ID_SET}`, JSON.stringify(ids.map(Number)));
  }
  owners(kind: TextKind, after: string, limit: number) { return textOwners(this.db, kind, after, limit); }
  async query<K extends TextKind>(kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
    if (textEmpty(kind, args, ID_SET)) return [];
    const { columns, join, filter, params, weights } = textRead(kind, args, ID_SET);
    const match = args.terms.map(t => `"${t.replace(/"/g, '""')}"`).join(" OR ");
    const rank = `bm25(${tables[kind]}, ${weights[0]}, ${weights[1]})`;
    if (kind === "chunk") return await this.bestChunks(match, rank, `select ${columns} from ${join} where c.id in ${ID_SET} ${filter}`, params, args.limit, await this.within(args)) as unknown as TextMatch<K>[];
    return textMatches<K>(await all<TextData[K] & { text_score: number }>(this.db,
      `select ${columns},${rank} text_score from rows_fts f join ${join} on r.id = f.rowid where rows_fts match ? ${filter} order by text_score limit ?`, match, ...params, args.limit));
  }
  /**
   * The passages of a search in a few small spaces, read from the space indexes alone (one covers the passages with a
   * vector, one those without). Ranked over the whole index, a small space's own came so far down that tens of
   * thousands of others were read back first, and the search ran out of its five seconds. Null: every space, or too
   * many passages for this to pay.
   */
  private async within(args: TextQuery): Promise<{ sql: string; params: string[] } | null> {
    if (!args.spaces?.length) return null;
    const spaces = args.spaces.map(() => "?").join(",");
    const own = ["not null", "null"].map(v => `select id from chunks where space_id in (${spaces}) and embedding is ${v}`).join(" union all ");
    const params = [...args.spaces, ...args.spaces];
    if ((await one<{ n: number }>(this.db, `select count(*) n from (select 1 from (${own}) limit ${FEW + 1})`, ...params))!.n > FEW) return null;
    const originals = args.visibility?.entrySources?.map(e => e.originalId) ?? [];
    return originals.length ? { sql: `${own} union all select id from chunks where source_id in ${ID_SET}`, params: [...params, JSON.stringify(originals)] } : { sql: own, params };
  }
  /**
   * Passages ranked by the index alone, then read back from the best down until enough of them are in scope: the same
   * ones, in the same order, as ranking them joined. Joined first, every passage with a common word in it had its row
   * and its source read, a few hundred thousand of them for the sixty that are kept. `within`: only these are ranked.
   */
  private async bestChunks(match: string, rank: string, read: string, params: (string | number)[], limit: number, within: { sql: string; params: string[] } | null): Promise<TextMatch<"chunk">[]> {
    const out: TextMatch<"chunk">[] = [];
    let batch: { id: number; score: number }[] = [], size = limit * AHEAD;
    const take = async () => {
      const rows = new Map((await all<TextData["chunk"]>(this.db, read, JSON.stringify(batch.map(r => r.id)), ...params)).map(r => [r.id, r]));
      for (const { id, score } of batch) {
        const data = rows.get(id);
        if (data && out.length < limit) out.push({ id: String(id), rank: out.length, score, data });
      }
      batch = [];
      size = Math.min(size * 2, MOST);
    };
    // The plus sign keeps the ids a filter: without it the index is searched once for each of them.
    const only = within ? ` and +rowid in (${within.sql})` : "";
    for await (const r of iterate<{ id: number; score: number }>(this.db, `select rowid id, ${rank} score from chunks_fts where chunks_fts match ?${only} order by ${rank}`, match, ...(within?.params ?? []))) {
      batch.push(r);
      if (batch.length < size) continue;
      await take();
      if (out.length >= limit) return out;
    }
    if (batch.length) await take();
    return out;
  }
}
