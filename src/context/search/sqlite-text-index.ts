import type { App } from "../../core/app.ts";
import { all, iterate, one, run, stmt, exec, withinTx } from "../../core/db.ts";
import { levelSql } from "../sources/intake/attention.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextOwner, TextIndexBackend } from "./text-index.ts";
import { textScope } from "./text-scope.ts";
import { classExclusion } from "../../kernel/modules/context-classes.ts";

/** A set of ids read from one JSON array parameter (source ids, ids left out, the originals a share entry opens). */
const ID_SET = "(select value from json_each(?))";

/** How many of the best passages are read back at first for each one wanted, and at most at a time. */
const AHEAD = 4, MOST = 50_000;

/** Up to this many passages in the named spaces, only those are ranked (`within`). */
const FEW = 800_000;

type Database = App["db"];
const definitions = {
  chunk: { table: "chunks_fts", columns: "title,body", map: null, key: "id", main: "chunks", alias: "c", weight: 4 },
  page: { table: "pages_fts", columns: "title,body", map: "page_rowids", key: "page_id", main: "pages", alias: "p", weight: 4 },
  memory: { table: "memories_fts", columns: "subject,content", map: "memory_rowids", key: "memory_id", main: "memories", alias: "m", weight: 2 },
  requirement: { table: "reqs_fts", columns: "title,body", map: "req_rowids", key: "node_id", main: "req_nodes", alias: "q", weight: 3 },
} as const;

/** SQLite owns the contentless tables and the three business-id mappings. No transaction is added here. */
export class SQLiteTextIndex implements TextIndexBackend {
  readonly db: Database;
  constructor(db: Database) { this.db = db; }
  async create(kind: TextKind) {
    const d = definitions[kind];
    await exec(this.db, `create virtual table if not exists ${d.table} using fts5(${d.columns}, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2")`);
    if (d.map) await exec(this.db, `create table if not exists ${d.map}(rowid integer primary key, ${d.key} text unique not null)`);
  }
  private async mappedRowid(kind: Exclude<TextKind, "chunk">, id: string) {
    const d = definitions[kind];
    return (await one<{ rowid: number }>(this.db, `select rowid from ${d.map} where ${d.key} = ?`, id))?.rowid;
  }
  async put(kind: TextKind, records: TextRecord[]) {
    if (!records.length) return;
    const d = definitions[kind];
    await withinTx(this.db, async () => {
      // Chunks use their actual integer primary key; replacement is bounded by the supplied batch.
      if (kind === "chunk") {
        await run(this.db, `delete from ${d.table} where rowid in (select value from json_each(?))`, JSON.stringify(records.map((r) => Number(r.id))));
        await run(this.db, `insert into ${d.table}(rowid,${d.columns}) select json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]') from json_each(?)`,
          JSON.stringify([...new Map(records.map((r) => [Number(r.id), [Number(r.id), r.titleTerms.join(" "), r.bodyTerms.join(" ")]])).values()]));
        return;
      }
      const insert = stmt(this.db, `insert into ${d.table}(rowid,${d.columns}) values(?,?,?)`);
      const remove = stmt(this.db, `delete from ${d.table} where rowid = ?`);
      for (const record of records) {
        const existing = await this.mappedRowid(kind, record.id);
        if (existing !== undefined) await remove.run(existing);
        const rowid = existing ?? Number((await run(this.db, `insert into ${d.map}(${d.key}) values(?)`, record.id)).lastInsertRowid);
        await insert.run(rowid, record.titleTerms.join(" "), record.bodyTerms.join(" "));
      }
    });
  }
  async remove(kind: TextKind, ids: string[]) {
    if (!ids.length) return;
    const d = definitions[kind];
    // In one statement each: dropping an index takes out hundreds of thousands of rows.
    await withinTx(this.db, async () => {
      const given = JSON.stringify(kind === "chunk" ? ids.map(Number) : ids);
      const rowids = kind === "chunk" ? given : JSON.stringify((await all<{ rowid: number }>(this.db, `select rowid from ${d.map} where ${d.key} in (select value from json_each(?))`, given)).map((r) => r.rowid));
      await run(this.db, `delete from ${d.table} where rowid in (select value from json_each(?))`, rowids);
      if (d.map) await run(this.db, `delete from ${d.map} where rowid in (select value from json_each(?))`, rowids);
    });
  }
  /** A single bounded read, with mappings kept inside SQLite. */
  async owners(kind: TextKind, after: string, limit: number, mapped: boolean): Promise<TextOwner[]> {
    const d = definitions[kind];
    const mapping = mapped && d.map ? `join ${d.map} r on r.${d.key} = ${d.alias}.id` : "";
    if (kind === "requirement") {
      const rows = await all<{ id: string; space_id: string; body: string; acceptance: string; status: string; kind: string; path_title: string }>(this.db,
        `with recursive batch as (select * from req_nodes where id > ? order by id limit ?),
         ancestors(root,id,parent_id,title,depth) as (
           select id,id,parent_id,title,0 from batch union all
           select a.root,n.id,n.parent_id,n.title,a.depth+1 from ancestors a join req_nodes n on n.id=a.parent_id where a.depth < 20
         ) select b.id,b.space_id,b.body,b.acceptance,b.status,b.kind,a.title path_title
         from batch b join ancestors a on a.root=b.id order by b.id,a.depth desc`, after, limit);
      const owners = new Map<string, TextOwner>();
      for (const r of rows) {
        const owner = owners.get(r.id);
        if (owner) owner.title += ` / ${r.path_title}`;
        else owners.set(r.id, { id: r.id, spaceId: r.space_id, title: r.path_title, body: `${r.body}\n${r.acceptance}`, indexable: r.status === "active" && r.kind !== "test" });
      }
      return [...owners.values()];
    }
    if (kind === "chunk") return (await all<{ id: number; space_id: string; title: string; path: string; text: string; stitle: string; uri: string; deleted_at: string | null }>(this.db,
      "select c.id,c.space_id,c.title,c.path,c.text,s.title stitle,s.uri,s.deleted_at from chunks c join sources s on s.id=c.source_id where c.id > ? order by c.id limit ?", Number(after), limit))
      .map(r => ({ id: String(r.id), spaceId: r.space_id, title: `${r.stitle} ${r.title} ${r.path} ${r.uri}`, body: r.text, indexable: !r.deleted_at }));
    if (kind === "page") return (await all<{ id: string; space_id: string; slug: string }>(this.db,
      `select p.id,p.space_id,p.slug from pages p ${mapping} where p.id > ? order by p.id limit ?`, after, limit))
      .map(r => ({ id: r.id, spaceId: r.space_id, slug: r.slug, title: "", body: "", indexable: true }));
    return (await all<{ id: string; space_id: string; subject: string; content: string; asks: string; tags: string }>(this.db,
      `select m.id,m.space_id,m.subject,m.content,m.asks,m.tags from memories m ${mapping} where m.id > ? order by m.id limit ?`, after, limit))
      .map(r => ({ id: r.id, spaceId: r.space_id, title: r.subject, body: r.content, asks: r.asks, tags: r.tags, indexable: true }));
  }
  async query<K extends TextKind>(kind: K, args: TextQuery): Promise<TextMatch<K>[]> {
    const d = definitions[kind], v = args.visibility ?? {}, a = d.alias;
    const space = textScope(kind, a, args, ID_SET);
    if (!args.terms.length || !space) return [];
    const match = args.terms.map(t => `"${t.replace(/"/g, '""')}"`).join(" OR ");
    const params: (string | number)[] = [...space.params];
    const scope = space.sql;
    let filter = "";
    let columns: string;
    let join: string;
    if (kind === "chunk") {
      columns = `c.id,c.space_id,c.title,c.path,c.source_id,s.uri,s.kind,s.title stitle,c.line_start,c.line_end,c.text,${levelSql()} attention,s.hash`;
      join = "chunks c join sources s on s.id = c.source_id";
      if (v.sourceKinds?.length) { filter += ` and s.kind in (${v.sourceKinds.map(() => "?").join(",")})`; params.push(...v.sourceKinds); }
      if (v.sourceIds) { filter += ` and c.source_id in ${ID_SET}`; params.push(JSON.stringify(v.sourceIds)); }
      filter += ` and s.deleted_at is null ${v.includeIgnored ? "" : `and coalesce(${levelSql()}, '') != 'ignore'`}`;
      const closed = v.excludeClasses && classExclusion(v.excludeClasses, { kind: "s.kind", uri: "s.uri" });
      if (closed) { filter += ` and ${closed.sql}`; params.push(...closed.params); }
    } else {
      join = `join ${d.map} r on r.rowid = f.rowid join ${d.main} ${a} on ${a}.id = r.${d.key}`;
      columns = kind === "page" ? "p.id,p.space_id,p.slug,p.title,p.summary,p.body,p.asks" : kind === "memory" ? "m.id,m.space_id,m.kind,m.subject,m.content,m.status,m.asks" : "q.id,q.space_id,q.kind,q.title,q.body,q.acceptance";
      if (kind === "requirement") filter += " and q.status = 'active'";
      if (kind === "memory") {
        if (v.asOf) {
          filter += ` and (m.created_at <= ? and (m.status = 'active'
            or (m.status = 'superseded' and coalesce((select n.created_at from memories n where n.id = m.superseded_by), m.updated_at) > ?)
            or (m.status = 'retracted' and coalesce(m.valid_to, m.updated_at) > ?)))`;
          params.push(v.asOf, v.asOf, v.asOf);
        } else if (!v.includeHistory) filter += " and m.status = 'active'";
        if (v.ignoreRunId !== undefined) { filter += " and coalesce(m.run_id, '') != ?"; params.push(v.ignoreRunId); }
      }
      if (kind === "page" && v.asOf) { filter += " and p.updated_at <= ?"; params.push(v.asOf); }
      const closed = kind === "page" && v.excludeClasses && classExclusion(v.excludeClasses, { kind: "p.kind", slug: "p.slug" });
      if (closed) { filter += ` and ${closed.sql}`; params.push(...closed.params); }
      if (v.excludeIds) { filter += ` and ${a}.id not in ${ID_SET}`; params.push(JSON.stringify(v.excludeIds)); }
    }
    const weights = args.weights ?? [d.weight, 1];
    const rank = `bm25(${d.table}, ${weights[0]}, ${weights[1]})`;
    if (kind === "chunk") return await this.bestChunks(match, rank, `select ${columns} from ${join} where c.id in ${ID_SET} ${scope} ${filter}`, params, args.limit, await this.within(args)) as unknown as TextMatch<K>[];
    const rows = await all<TextData[K] & { text_score: number }>(this.db, `select ${columns},${rank} text_score from ${d.table} f ${join} where ${d.table} match ? ${scope} ${filter} order by ${rank} limit ?`, match, ...params, args.limit);
    return rows.map(({ text_score, ...data }, rank) => ({ id: String(data.id), rank, score: text_score, data: data as unknown as TextData[K] }));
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
