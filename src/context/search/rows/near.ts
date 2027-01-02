import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../../core/app.ts";
import { all, type Db, iterate } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import { json } from "../../../core/util.ts";
import { readProcess } from "../read-process.ts";
import { andNot, type SkipRule } from "../context-off.ts";
import { storedScore } from "../vectors/vector-codec.ts";
import type { RowPart, RowPlace } from "./kinds.ts";

/** 一路按意思的查法：哪些种类的哪几种行，取最近的几条内容。一条内容只按它最近的一行算。 */
export type NearLane = { kinds: readonly string[]; parts: readonly RowPart[]; limit: number };
/**
 * 两条一样近时，新的和本空间的先用（docs/v2/context/recall.md）：旧的、别处的要近这么多才排得上。
 */
export type NearPreference = { spaceId: string; at: string };
export type NearQuery = {
  lanes: readonly NearLane[];
  spaces?: readonly string[];
  /** 连失效的一起查。 */
  history?: boolean;
  /** 只在这些条目里找：一条只读查询，列 id。 */
  among?: { sql: string; params: SQLInputValue[] };
  /** 排得上的条目里留哪些，截断之前一批批问：一条只读查询，第一个参数是这一批的编号，列 id。条件要连别的表、符合的又很多时用它，不用 `among`。 */
  keep?: { sql: string; params: SQLInputValue[] };
  /** 不要的（context-off.ts），这里只用来去掉太旧的。 */
  skip?: readonly SkipRule[];
  /** 比这个还远的不要。 */
  floor?: number;
  prefer?: NearPreference;
};
export type RowHit = { kind: string; item: string; part: RowPart; at: string; text: string; place: RowPlace; score: number };

const OLDER = 0.07, HALF_LIFE_DAYS = 14, ELSEWHERE = 0.05;
function farther(row: { space_id: string; at: string }, p: NearPreference) {
  const days = Math.max(0, Date.parse(p.at) - Date.parse(row.at)) / 86_400_000;
  return OLDER * (1 - 0.5 ** (days / HALF_LIFE_DAYS)) + (row.space_id === p.spaceId ? 0 : ELSEWHERE);
}

type Scored = { id: number; kind: string; item: string; part: RowPart; space_id: string; at: string; embedding: Uint8Array };
const inJson = "in (select value from json_each(?))";

/**
 * 在读进程里：所有行扫一遍，几路各取各的。`drop` 和 `keep` 一样，在截断之前问，只问排得上的，
 * 所以可以是一条贵的查询；它给的是不要的。
 */
export async function scanRows(db: Db, q: Float32Array, o: NearQuery, drop?: (items: string[]) => Promise<Iterable<string>>): Promise<RowHit[][]> {
  if (o.spaces?.length === 0) return o.lanes.map(() => []);
  const [kinds, parts] = [o.lanes.flatMap(l => l.kinds), o.lanes.flatMap(l => l.parts)].map(l => JSON.stringify([...new Set(l)]));
  const where = `embedding is not null and kind ${inJson}${o.spaces ? ` and space_id ${inJson}` : ""}`, skip = andNot(o.skip ?? [], { kind: "kind", at: "at" });
  // 整张表走一遍，别的种类也要一行行跳过；照索引的先后取，行又散在各处。所以先从索引里列编号，再按编号顺着取。
  const from = o.among ? `search_rows indexed by search_rows_item where ${where} and item in (${o.among.sql})`
    : `search_rows where id in (select id from search_rows indexed by search_rows_embedded where ${where})`;
  const params: SQLInputValue[] = [kinds, ...(o.spaces ? [JSON.stringify(o.spaces)] : []), ...(o.among?.params ?? []), parts, ...skip.params];
  const lanes = o.lanes.map(l => ({ kinds: new Set(l.kinds), parts: new Set<string>(l.parts), limit: l.limit, best: new Map<string, { id: number; item: string; score: number }>() }));
  for await (const r of iterate<Scored>(db, `select id,kind,item,part,space_id,at,embedding from ${from} and part ${inJson}${o.history ? "" : " and live = 1"}${skip.sql}`, ...params)) {
    let score = storedScore(q, r.embedding);
    if (score === -Infinity) continue;
    if (o.prefer) score -= farther(r, o.prefer);
    if (o.floor !== undefined && score < o.floor) continue;
    for (const l of lanes) {
      if (!l.kinds.has(r.kind) || !l.parts.has(r.part)) continue;
      const key = `${r.kind}:${r.item}`, had = l.best.get(key);
      if (!had || had.score < score) l.best.set(key, { id: r.id, item: r.item, score });
    }
  }
  const picked = await seqMap(lanes, async (l) => {
    const order = [...l.best.values()].sort((a, b) => b.score - a.score || a.id - b.id);
    if (!drop && !o.keep) return order.slice(0, l.limit);
    const kept: typeof order = [], step = Math.max(64, l.limit);
    for (let i = 0; i < order.length && kept.length < l.limit; i += step) {
      const some = order.slice(i, i + step), items = some.map(h => h.item), out = new Set(await drop?.(items));
      const stay = o.keep && new Set((await all<{ id: string }>(db, o.keep.sql, JSON.stringify(items), ...o.keep.params)).map(r => r.id));
      kept.push(...some.filter(h => !out.has(h.item) && (!stay || stay.has(h.item))));
    }
    return kept.slice(0, l.limit);
  });
  const rows = new Map((await all<{ id: number; kind: string; item: string; part: RowPart; at: string; text: string; place: string | null }>(db,
    `select id,kind,item,part,at,text,place from search_rows where id ${inJson}`, JSON.stringify([...new Set(picked.flat().map(h => h.id))]))).map(r => [r.id, r]));
  return picked.map(list => list.flatMap(({ id, score }) => {
    const r = rows.get(id);
    return r ? [{ kind: r.kind, item: r.item, part: r.part, at: r.at, text: r.text, place: json<RowPlace>(r.place, {}), score }] : [];
  }));
}

/** `idleAt`：不要那时已经闲置的记忆（kernel/agent/run/idle-memories.ts）。 */
export const nearRows = (app: App, vector: Float32Array, query: NearQuery, idleAt?: string) =>
  readProcess(app, "vector").request<RowHit[][]>({ op: "near-rows", vector, query, idleAt }, 30_000);
