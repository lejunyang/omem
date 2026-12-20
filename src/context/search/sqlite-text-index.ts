import type { App } from "../../core/app.ts";
import { all, one, run, stmt, exec } from "../../core/db.ts";
import { levelSql } from "../sources/intake/attention.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextOwner, TextIndexBackend } from "./text-index.ts";
import { textScope } from "./text-scope.ts";
import { classExclusion } from "../../kernel/modules/context-classes.ts";

/** A set of ids read from one JSON array parameter (source ids, ids left out, the originals a share entry opens). */
const ID_SET = "(select value from json_each(?))";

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
  create(kind: TextKind) {
    const d = definitions[kind];
    exec(this.db, `create virtual table if not exists ${d.table} using fts5(${d.columns}, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2")`);
    if (d.map) exec(this.db, `create table if not exists ${d.map}(rowid integer primary key, ${d.key} text unique not null)`);
  }
  private mappedRowid(kind: Exclude<TextKind, "chunk">, id: string) {
    const d = definitions[kind];
    return one<{ rowid: number }>(this.db, `select rowid from ${d.map} where ${d.key} = ?`, id)?.rowid;
  }
  put(kind: TextKind, records: TextRecord[]) {
    if (!records.length) return;
    const d = definitions[kind];
    const insert = stmt(this.db, `insert into ${d.table}(rowid,${d.columns}) values(?,?,?)`);
    const remove = stmt(this.db, `delete from ${d.table} where rowid = ?`);
    // Chunks use their actual integer primary key; replacement is bounded by the supplied batch.
    if (kind === "chunk") {
      for (const record of records) {
        remove.run(Number(record.id));
        insert.run(Number(record.id), record.titleTerms.join(" "), record.bodyTerms.join(" "));
      }
      return;
    }
    for (const record of records) {
      const existing = this.mappedRowid(kind, record.id);
      if (existing !== undefined) remove.run(existing);
      const rowid = existing ?? Number(run(this.db, `insert into ${d.map}(${d.key}) values(?)`, record.id).lastInsertRowid);
      insert.run(rowid, record.titleTerms.join(" "), record.bodyTerms.join(" "));
    }
  }
  remove(kind: TextKind, ids: string[]) {
    if (!ids.length) return;
    const d = definitions[kind];
    const remove = stmt(this.db, `delete from ${d.table} where rowid = ?`);
    for (const id of ids) {
      const rowid = kind === "chunk" ? Number(id) : this.mappedRowid(kind, id);
      if (rowid !== undefined) {
        remove.run(rowid);
        if (d.map) run(this.db, `delete from ${d.map} where rowid = ?`, rowid);
      }
    }
  }
  /** A single bounded read, with mappings kept inside SQLite. */
  owners(kind: TextKind, after: string, limit: number, mapped: boolean): TextOwner[] {
    const d = definitions[kind];
    const mapping = mapped && d.map ? `join ${d.map} r on r.${d.key} = ${d.alias}.id` : "";
    if (kind === "requirement") {
      const rows = all<{ id: string; space_id: string; body: string; acceptance: string; status: string; kind: string; path_title: string }>(this.db,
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
    if (kind === "chunk") return all<{ id: number; space_id: string; title: string; path: string; text: string; stitle: string; uri: string; deleted_at: string | null }>(this.db,
      "select c.id,c.space_id,c.title,c.path,c.text,s.title stitle,s.uri,s.deleted_at from chunks c join sources s on s.id=c.source_id where c.id > ? order by c.id limit ?", Number(after), limit)
      .map(r => ({ id: String(r.id), spaceId: r.space_id, title: `${r.stitle} ${r.title} ${r.path} ${r.uri}`, body: r.text, indexable: !r.deleted_at }));
    if (kind === "page") return all<{ id: string; space_id: string; slug: string }>(this.db,
      `select p.id,p.space_id,p.slug from pages p ${mapping} where p.id > ? order by p.id limit ?`, after, limit)
      .map(r => ({ id: r.id, spaceId: r.space_id, slug: r.slug, title: "", body: "", indexable: true }));
    return all<{ id: string; space_id: string; subject: string; content: string; asks: string; tags: string }>(this.db,
      `select m.id,m.space_id,m.subject,m.content,m.asks,m.tags from memories m ${mapping} where m.id > ? order by m.id limit ?`, after, limit)
      .map(r => ({ id: r.id, spaceId: r.space_id, title: r.subject, body: r.content, asks: r.asks, tags: r.tags, indexable: true }));
  }
  query<K extends TextKind>(kind: K, args: TextQuery): TextMatch<K>[] {
    const d = definitions[kind], v = args.visibility ?? {}, a = d.alias;
    const space = textScope(kind, a, args, ID_SET);
    if (!args.terms.length || !space) return [];
    const params: (string | number)[] = [args.terms.map(t => `"${t.replace(/"/g, '""')}"`).join(" OR "), ...space.params];
    const scope = space.sql;
    let filter = "";
    let columns: string;
    let join: string;
    if (kind === "chunk") {
      columns = `c.id,c.space_id,c.title,c.path,c.source_id,s.uri,s.kind,s.title stitle,c.line_start,c.line_end,c.text,${levelSql()} attention,s.hash`;
      join = "join chunks c on c.id = f.rowid join sources s on s.id = c.source_id";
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
    const rows = all<TextData[K] & { text_score: number }>(this.db, `select ${columns},${rank} text_score from ${d.table} f ${join} where ${d.table} match ? ${scope} ${filter} order by ${rank} limit ?`, ...params, args.limit);
    return rows.map(({ text_score, ...data }, rank) => ({ id: String(data.id), rank, score: text_score, data: data as unknown as TextData[K] }));
  }
}
