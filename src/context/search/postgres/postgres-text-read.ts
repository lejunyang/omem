import type { Db } from "../../../core/db.ts";
import { all } from "../../../core/db.ts";
import { levelSql } from "../../sources/intake/attention.ts";
import type { TextKind, TextQuery, TextData, TextMatch, TextOwner } from "../text-index.ts";
import { textScope } from "../text-scope.ts";
import { classExclusion } from "../../../kernel/modules/context-classes.ts";

/** A set of ids read from one JSON array parameter (source ids, ids left out, the originals a share entry opens). */
const ID_SET = "(select value from json_array_elements_text(cast(? as json)) as ids(value))";

export const postgresTextDefinitions = {
  chunk: { main: "chunks", alias: "c", weight: 4 },
  page: { main: "pages", alias: "p", weight: 4 },
  memory: { main: "memories", alias: "m", weight: 2 },
  requirement: { main: "req_nodes", alias: "q", weight: 3 },
} as const;

/** Owner preparation is independent of the index's scoring and storage. */
export async function postgresTextOwners(db: Db, table: string, kind: TextKind, after: string, limit: number, mapped: boolean, lockPageRows = false): Promise<TextOwner[]> {
  const d = postgresTextDefinitions[kind];
  const mapping = mapped && (kind === "page" || kind === "memory") ? `join ${table} r on r.id = ${d.alias}.id` : "";
  if (kind === "requirement") {
    const rows = await all<{ id: string; space_id: string; body: string; acceptance: string; status: string; kind: string; path_title: string }>(db,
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
  if (kind === "chunk") return (await all<{ id: number; space_id: string; title: string; path: string; text: string; stitle: string; uri: string; deleted_at: string | null }>(db,
    "select c.id,c.space_id,c.title,c.path,c.text,s.title stitle,s.uri,s.deleted_at from chunks c join sources s on s.id=c.source_id where c.id > ? order by c.id limit ?", Number(after), limit))
    .map(r => ({ id: String(r.id), spaceId: r.space_id, title: `${r.stitle} ${r.title} ${r.path} ${r.uri}`, body: r.text, indexable: !r.deleted_at }));
  if (kind === "page") return (await all<{ id: string; space_id: string; slug: string }>(db,
    `select p.id,p.space_id,p.slug from pages p ${mapping} where p.id > ? order by p.id limit ? ${lockPageRows ? "for update of p" : ""}`, after, limit))
    .map(r => ({ id: r.id, spaceId: r.space_id, slug: r.slug, title: "", body: "", indexable: true }));
  return (await all<{ id: string; space_id: string; subject: string; content: string; asks: string; tags: string }>(db,
    `select m.id,m.space_id,m.subject,m.content,m.asks,m.tags from memories m ${mapping} where m.id > ? order by m.id limit ?`, after, limit))
    .map(r => ({ id: r.id, spaceId: r.space_id, title: r.subject, body: r.content, asks: r.asks, tags: r.tags, indexable: true }));

}

/** Nothing can match: no terms, or no space and no original a share entry opens. */
export const postgresTextEmpty = (kind: TextKind, args: TextQuery) => !args.terms.length || !textScope(kind, postgresTextDefinitions[kind].alias, args, ID_SET);

/** All PostgreSQL rankings filter before LIMIT and return the same business payload. Call after `postgresTextEmpty`. */
export function postgresTextRead(kind: TextKind, args: TextQuery) {
  const d = postgresTextDefinitions[kind], v = args.visibility ?? {}, a = d.alias;
  const space = textScope(kind, a, args, ID_SET) ?? { sql: " and 1=0", params: [] };
  const params: (string | number)[] = [...space.params];
  const scope = space.sql;
  let filter = "";
  let columns: string;
  let join: string;
  if (kind === "chunk") {
    columns = `c.id,c.space_id,c.title,c.path,c.source_id,s.uri,s.kind,s.title stitle,c.line_start,c.line_end,c.text,${levelSql()} attention,s.hash`;
    join = "join chunks c on c.id = f.id join sources s on s.id = c.source_id";
    if (v.sourceKinds?.length) { filter += ` and s.kind in (${v.sourceKinds.map(() => "?").join(",")})`; params.push(...v.sourceKinds); }
    if (v.sourceIds) { filter += ` and c.source_id in ${ID_SET}`; params.push(JSON.stringify(v.sourceIds)); }
    filter += ` and s.deleted_at is null ${v.includeIgnored ? "" : `and coalesce(${levelSql()}, '') != 'ignore'`}`;
    const closed = v.excludeClasses && classExclusion(v.excludeClasses, { kind: "s.kind", uri: "s.uri" });
    if (closed) { filter += ` and ${closed.sql}`; params.push(...closed.params); }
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
    const closed = kind === "page" && v.excludeClasses && classExclusion(v.excludeClasses, { kind: "p.kind", slug: "p.slug" });
    if (closed) { filter += ` and ${closed.sql}`; params.push(...closed.params); }
    if (v.excludeIds) { filter += ` and ${a}.id not in ${ID_SET}`; params.push(JSON.stringify(v.excludeIds)); }
  }
  return { columns, join, filter: scope + filter, params, weights: args.weights ?? [d.weight, 1] };
}

export function postgresTextMatches<K extends TextKind>(rows: (TextData[K] & { text_score: number })[]): TextMatch<K>[] {
  return rows.map(({ text_score, ...data }, rank) => ({ id: String(data.id), rank, score: text_score, data: data as unknown as TextData[K] }));
}

/** Quoted tsquery lexemes, not SQL literals: quotes and backslashes have their own escaping. */
export function postgresOrQuery(terms: string[]): string {
  return terms.map(term => "'" + term.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'").join(" | ");
}
