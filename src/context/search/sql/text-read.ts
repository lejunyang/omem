import type { Db } from "../../../core/db.ts";
import { all } from "../../../core/db.ts";
import { levelSql } from "../../sources/intake/level-sql.ts";
import type { TextKind, TextQuery, TextData, TextMatch, TextOwner } from "../text-index.ts";
import { wordedPart } from "../rows/kinds.ts";
import { classExclusion } from "../../../kernel/modules/context-classes.ts";

/** The table a kind's ids belong to, and how much its title counts next to its body. */
export const textDefinitions = {
  chunk: { main: "chunks", alias: "c", weight: 4, join: "chunks c join sources s on s.id = c.source_id",
    columns: `c.id,c.space_id,c.title,c.path,c.source_id,s.uri,s.kind,s.title stitle,c.line_start,c.line_end,c.text,${levelSql()} attention,s.hash` },
  row: { main: "search_rows", alias: "r", weight: 4, join: "search_rows r", columns: "r.id,r.kind,r.item,r.part,r.space_id,r.place" },
} as const;

/** What a rebuild writes, a batch by id. Independent of the index's scoring and storage. */
export async function textOwners(db: Db, kind: TextKind, after: string, limit: number): Promise<TextOwner[]> {
  if (kind === "row") return (await all<{ id: number; space_id: string; title: string; also: string; text: string; part: string }>(db,
    "select id,space_id,title,also,text,part from search_rows where id > ? order by id limit ?", Number(after), limit))
    .map(r => ({ id: String(r.id), spaceId: r.space_id, title: `${r.title} ${r.also}`, body: r.text, indexable: wordedPart(r.part) }));
  return (await all<{ id: number; space_id: string; title: string; path: string; text: string; stitle: string; uri: string; deleted_at: string | null }>(db,
    "select c.id,c.space_id,c.title,c.path,c.text,s.title stitle,s.uri,s.deleted_at from chunks c join sources s on s.id=c.source_id where c.id > ? order by c.id limit ?", Number(after), limit))
    .map(r => ({ id: String(r.id), spaceId: r.space_id, title: `${r.stitle} ${r.title} ${r.path} ${r.uri}`, body: r.text, indexable: !r.deleted_at }));
}

/**
 * The space condition of a text query, the named spaces, or every
 * space but the excluded ones; for chunks, also the originals a share entry lets this search read
 * (`visibility.entrySources`), and nothing else of their spaces. Null: nothing can match. The other
 * filters (kinds, source ids, deleted, ignored) are added after it and still apply to those originals.
 * `idSet` is the dialect's set read from one JSON array parameter (as for source ids): however many
 * originals, they take one parameter.
 */
function textScope(kind: TextKind, alias: string, args: Pick<TextQuery, "spaces" | "visibility">, idSet: string): { sql: string; params: string[] } | null {
  const v = args.visibility ?? {};
  const originals = kind === "chunk" && v.entrySources?.length ? [...new Set(v.entrySources.map(e => e.originalId))] : [];
  const list = (ids: readonly string[]) => ids.map(() => "?").join(",");
  const inOriginals = `${alias}.source_id in ${idSet}`;
  const opened = originals.length ? [JSON.stringify(originals)] : [];
  if (args.spaces?.length === 0) return originals.length ? { sql: ` and ${inOriginals}`, params: opened } : null;
  if (args.spaces?.length) return originals.length
    ? { sql: ` and (${alias}.space_id in (${list(args.spaces)}) or ${inOriginals})`, params: [...args.spaces, ...opened] }
    : { sql: ` and ${alias}.space_id in (${list(args.spaces)})`, params: args.spaces };
  if (v.excludeSpaces?.length) return originals.length
    ? { sql: ` and (${alias}.space_id not in (${list(v.excludeSpaces)}) or ${inOriginals})`, params: [...v.excludeSpaces, ...opened] }
    : { sql: ` and ${alias}.space_id not in (${list(v.excludeSpaces)})`, params: v.excludeSpaces };
  return { sql: "", params: [] };
}

/** Nothing can match: no terms, or no space and no original a share entry opens. */
export const textEmpty = (kind: TextKind, args: TextQuery, idSet: string) => !args.terms.length || !textScope(kind, textDefinitions[kind].alias, args, idSet);

/** Filters before LIMIT, shared by every index. Call after `textEmpty`. `join` starts at the kind's own table. */
export function textRead(kind: TextKind, args: TextQuery, idSet: string) {
  const d = textDefinitions[kind], v = args.visibility ?? {};
  const space = textScope(kind, d.alias, args, idSet) ?? { sql: " and 1=0", params: [] };
  const params: (string | number)[] = [...space.params];
  let filter = space.sql;
  if (kind === "chunk") {
    if (v.sourceKinds?.length) { filter += ` and s.kind in (${v.sourceKinds.map(() => "?").join(",")})`; params.push(...v.sourceKinds); }
    if (v.sourceIds) { filter += ` and c.source_id in ${idSet}`; params.push(JSON.stringify(v.sourceIds)); }
    filter += ` and s.deleted_at is null ${v.includeIgnored ? "" : `and coalesce(${levelSql()}, '') != 'ignore'`}`;
    const closed = v.excludeClasses && classExclusion(v.excludeClasses, { kind: "s.kind", uri: "s.uri" });
    if (closed) { filter += ` and ${closed.sql}`; params.push(...closed.params); }
  } else {
    if (v.rowKinds) { filter += ` and r.kind in (${v.rowKinds.map(() => "?").join(",") || "null"})`; params.push(...v.rowKinds); }
    if (v.rowParts) { filter += ` and r.part in (${v.rowParts.map(() => "?").join(",") || "null"})`; params.push(...v.rowParts); }
    if (!v.history) filter += " and r.live = 1";
    if (v.among) { filter += ` and r.item in (${v.among.sql})`; params.push(...v.among.params); }
  }
  return { columns: d.columns, join: d.join, filter, params, weights: args.weights ?? [d.weight, 1] };
}

export function textMatches<K extends TextKind>(rows: (TextData[K] & { text_score: number })[]): TextMatch<K>[] {
  return rows.map(({ text_score, ...data }, rank) => ({ id: String(data.id), rank, score: text_score, data: data as unknown as TextData[K] }));
}
