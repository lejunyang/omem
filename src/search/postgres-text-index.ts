import type { Db } from "../core/db.ts";
import { postgresTextDdl, postgresTextTables } from "./postgres-text-schema.ts";
import { all, stmt, exec } from "../core/db.ts";
import { levelSql } from "../sources/attention.ts";
import type { TextKind, TextRecord, TextQuery, TextData, TextMatch, TextOwner, TextIndexBackend } from "./text-index.ts";

const definitions = {
  chunk: { main: "chunks", alias: "c", weight: 4 },
  page: { main: "pages", alias: "p", weight: 4 },
  memory: { main: "memories", alias: "m", weight: 2 },
  requirement: { main: "req_nodes", alias: "q", weight: 3 },
} as const;

/** PostgreSQL owns business-id keys and weighted vectors on the caller's connection. */
export class PostgresTextIndex implements TextIndexBackend {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }
  create(kind: TextKind) { exec(this.db, postgresTextDdl(kind)); }
  put(kind: TextKind, records: TextRecord[]) {
    if (!records.length) return;
    const insert = stmt(this.db, `insert into ${postgresTextTables[kind]}(id,space_id,document)
      values(?,?,setweight(to_tsvector('simple', ?), 'A') || setweight(to_tsvector('simple', ?), 'D'))
      on conflict(id) do update set space_id=excluded.space_id,document=excluded.document`);
    for (const record of records) insert.run(kind === "chunk" ? Number(record.id) : record.id, record.spaceId, record.titleTerms.join(" "), record.bodyTerms.join(" "));
  }
  remove(kind: TextKind, ids: string[]) {
    if (!ids.length) return;
    const remove = stmt(this.db, `delete from ${postgresTextTables[kind]} where id = ?`);
    for (const id of ids) remove.run(kind === "chunk" ? Number(id) : id);
  }
  /** A bounded owner read; mapped page/memory batches use existing index membership. */
  owners(kind: TextKind, after: string, limit: number, mapped: boolean): TextOwner[] {
    const d = definitions[kind];
    const mapping = mapped && (kind === "page" || kind === "memory") ? `join ${postgresTextTables[kind]} r on r.id = ${d.alias}.id` : "";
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
    if (!args.terms.length || args.spaces?.length === 0) return [];
    const d = definitions[kind], v = args.visibility ?? {}, a = d.alias;
    const params: (string | number)[] = [];
    let scope = "";
    if (args.spaces?.length) { scope = ` and ${a}.space_id in (${args.spaces.map(() => "?").join(",")})`; params.push(...args.spaces); }
    else if (v.excludeSpaces?.length) { scope = ` and ${a}.space_id not in (${v.excludeSpaces.map(() => "?").join(",")})`; params.push(...v.excludeSpaces); }
    let filter = "";
    let columns: string;
    let join: string;
    if (kind === "chunk") {
      columns = `c.id,c.space_id,c.title,c.path,c.source_id,s.uri,s.kind,s.title stitle,c.line_start,c.line_end,c.text,${levelSql()} attention,s.hash`;
      join = "join chunks c on c.id = f.id join sources s on s.id = c.source_id";
      if (v.sourceKinds?.length) { filter += ` and s.kind in (${v.sourceKinds.map(() => "?").join(",")})`; params.push(...v.sourceKinds); }
      if (v.sourceIds) { filter += " and c.source_id in (select value from json_array_elements_text(cast(? as json)) as ids(value))"; params.push(JSON.stringify(v.sourceIds)); }
      filter += ` and s.deleted_at is null ${v.includeIgnored ? "" : `and coalesce(${levelSql()}, '') != 'ignore'`}`;
    } else {
      join = `join ${d.main} ${a} on ${a}.id = f.id`;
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
      if (v.excludeIds) { filter += ` and ${a}.id not in (select value from json_array_elements_text(cast(? as json)) as ids(value))`; params.push(JSON.stringify(v.excludeIds)); }
    }
    const weights = args.weights ?? [d.weight, 1];
    const scale = Math.max(...weights) || 1;
    // ts_rank arrays are D,C,B,A; unused B/C stay zero. Keep the requested ratio.
    const rankWeights = `{${weights[1] / scale},0,0,${weights[0] / scale}}`;
    const query = postgresOrQuery(args.terms);
    const rows = all<TextData[K] & { text_score: number }>(this.db,
      `select ${columns},ts_rank(cast(? as real[]),f.document,to_tsquery('simple', ?)) text_score
       from ${postgresTextTables[kind]} f ${join} where f.document @@ to_tsquery('simple', ?)
       ${scope} ${filter} order by text_score desc,f.id asc limit ?`, rankWeights, query, query, ...params, args.limit);
    return rows.map(({ text_score, ...data }, rank) => ({ id: String(data.id), rank, score: text_score, data: data as unknown as TextData[K] }));
  }
}

/** Quoted tsquery lexemes, not SQL literals: quotes and backslashes have their own escaping. */
export function postgresOrQuery(terms: string[]): string {
  return terms.map(term => "'" + term.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'").join(" | ");
}
