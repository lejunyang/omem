import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../../core/app.ts";
import { all, type Db, iterate } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import { json } from "../../../core/util.ts";
import { readProcess } from "../read-process.ts";
import { andNot } from "../context-off.ts";
import { storedScore } from "../vectors/vector-codec.ts";
import type { HeldRows } from "./held.ts";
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
  /** 这一类里早于那时的不要。 */
  skip?: readonly { kind: string; before: string }[];
  /** 比这个还远的不要。 */
  floor?: number;
  prefer?: NearPreference;
};
export type RowHit = { kind: string; item: string; part: RowPart; at: string; text: string; place: RowPlace; score: number };
/** 排名次要看的几列，不带文字和向量。 */
export type RowKey = { id: number; kind: string; item: string; space_id: string; at: string };
/** 收下一行和它的分数，可以略高一点，排到它时再问准的；`undefined` 是这一种行没有哪一路要。 */
export type Take = (kind: string, part: string) => ((row: RowKey, score: number) => void) | undefined;

const OLDER = 0.07, HALF_LIFE_DAYS = 14, ELSEWHERE = 0.05;
function farther({ spaceId, at }: NearPreference) {
  const now = Date.parse(at);
  return (r: RowKey) => OLDER * (1 - 0.5 ** (Math.max(0, now - Date.parse(r.at)) / 86_400_000 / HALF_LIFE_DAYS)) + (r.space_id === spaceId ? 0 : ELSEWHERE);
}

/** 先出最近的，一样近时先出编号小的。几万行里只要前几十条，用堆比整个排一遍快得多，也只有排到跟前的才要算准。 */
class Nearest {
  private readonly rows: RowKey[] = [];
  private readonly scores: number[] = [];
  add(row: RowKey, score: number) { this.rows.push(row); this.scores.push(score); }
  private ahead(a: number, b: number) { return a < this.rows.length && (this.scores[a] > this.scores[b] || this.scores[a] === this.scores[b] && this.rows[a].id < this.rows[b].id); }
  private settle(i: number) {
    for (;;) {
      const left = 2 * i + 1, near = this.ahead(left, i) ? left : i, first = this.ahead(left + 1, near) ? left + 1 : near;
      if (first === i) return;
      const row = this.rows[i], score = this.scores[i];
      this.rows[i] = this.rows[first]; this.scores[i] = this.scores[first];
      this.rows[first] = row; this.scores[first] = score;
      i = first;
    }
  }
  *taken(exact?: (row: RowKey) => number): Generator<{ row: RowKey; score: number }> {
    const sure = new Set<RowKey>();
    for (let i = (this.rows.length >> 1) - 1; i >= 0; i--) this.settle(i);
    while (this.rows.length) {
      const first = { row: this.rows[0], score: this.scores[0] };
      if (exact && !sure.has(first.row)) {
        sure.add(first.row);
        this.scores[0] = exact(first.row);
        this.settle(0);
        continue;
      }
      const row = this.rows.pop()!, score = this.scores.pop()!;
      if (this.rows.length) { this.rows[0] = row; this.scores[0] = score; this.settle(0); }
      yield first;
    }
  }
}

/** 最近的 `limit` 条内容。`near` 先给最近的；`stay`：一批里留下哪些，不留的不占名额。 */
async function pick(near: Iterable<{ row: RowKey; score: number }>, limit: number, floor: number, stay?: (items: string[]) => Promise<(item: string) => boolean>) {
  type Picked = { row: RowKey; score: number };
  const kept: Picked[] = [], seen = new Set<string>(), step = stay ? Math.max(64, limit) : limit;
  let some: Picked[] = [];
  const settle = async () => { const ok = await stay?.(some.map(h => h.row.item)); kept.push(...(ok ? some.filter(h => ok(h.row.item)) : some)); some = []; };
  for (const h of near) {
    if (h.score < floor) break;
    const key = `${h.row.kind}:${h.row.item}`;
    if (seen.has(key)) continue;
    seen.add(key);
    some.push(h);
    if (some.length < step) continue;
    await settle();
    if (kept.length >= limit) break;
  }
  if (kept.length < limit) await settle();
  return kept.slice(0, limit);
}

const inJson = "in (select value from json_each(?))";
/** 内存里还没有这些向量时，从库里一行行取。 */
async function fromDatabase(db: Db, q: Float32Array, o: NearQuery, take: Take) {
  const [kinds, parts] = [o.lanes.flatMap(l => l.kinds), o.lanes.flatMap(l => l.parts)].map(l => JSON.stringify([...new Set(l)]));
  const where = `embedding is not null and kind ${inJson}${o.spaces ? ` and space_id ${inJson}` : ""}`, skip = andNot(o.skip ?? [], { kind: "kind", at: "at" });
  // 整张表走一遍，别的种类也要一行行跳过；照索引的先后取，行又散在各处。所以先从索引里列编号，再按编号顺着取。
  const from = o.among ? `search_rows indexed by search_rows_item where ${where} and item in (${o.among.sql})`
    : `search_rows where id in (select id from search_rows indexed by search_rows_embedded where ${where})`;
  const params: SQLInputValue[] = [kinds, ...(o.spaces ? [JSON.stringify(o.spaces)] : []), ...(o.among?.params ?? []), parts, ...skip.params];
  for await (const { embedding, part, ...row } of iterate<RowKey & { part: string; embedding: Uint8Array }>(db,
    `select id,kind,item,part,space_id,at,embedding from ${from} and part ${inJson}${o.history ? "" : " and live = 1"}${skip.sql}`, ...params)) {
    const score = storedScore(q, embedding);
    if (score > -Infinity) take(row.kind, part)?.(row, score);
  }
}

/**
 * 在读进程里：所有行算一遍分，几路各取各的。`held` 是留在内存里的向量，还没装好就从库里取。`drop` 和 `keep` 一样，
 * 在截断之前问，只问排得上的，所以可以是一条贵的查询；它给的是不要的。
 */
export async function scanRows(db: Db, q: Float32Array, o: NearQuery, drop?: (items: string[]) => Promise<Iterable<string>>, held?: HeldRows): Promise<RowHit[][]> {
  if (o.spaces?.length === 0) return o.lanes.map(() => []);
  const lanes = o.lanes.map(l => ({ ...l, near: new Nearest() })), { floor = -Infinity } = o, less = o.prefer && farther(o.prefer), wanted = new Map<string, ReturnType<Take>>();
  const take: Take = (kind, part) => {
    const key = `${kind} ${part}`;
    if (!wanted.has(key)) {
      const mine = lanes.filter(l => l.kinds.includes(kind) && (l.parts as readonly string[]).includes(part)).map(l => l.near);
      wanted.set(key, mine.length ? (row, score) => {
        if (less) score -= less(row);
        if (score >= floor) for (const near of mine) near.add(row, score);
      } : undefined);
    }
    return wanted.get(key);
  };
  const read = () => fromDatabase(db, q, o, take), exact = await held?.scan(db, q, o, take);
  if (!exact) await (held ? held.meanwhile(read) : read());
  const stay = drop || o.keep ? async (items: string[]) => {
    const out = new Set(await drop?.(items));
    const ok = o.keep && new Set((await all<{ id: string }>(db, o.keep.sql, JSON.stringify(items), ...o.keep.params)).map(r => r.id));
    return (item: string) => !out.has(item) && (!ok || ok.has(item));
  } : undefined;
  const picked = await seqMap(lanes, l => pick(l.near.taken(exact && (row => exact(row) - (less?.(row) ?? 0))), l.limit, floor, stay));
  const rows = new Map((await all<{ id: number; kind: string; item: string; part: RowPart; at: string; text: string; place: string | null }>(db,
    `select id,kind,item,part,at,text,place from search_rows where id ${inJson}`, JSON.stringify([...new Set(picked.flat().map(h => h.row.id))]))).map(r => [r.id, r]));
  return picked.map(list => list.flatMap(({ row, score }) => {
    const r = rows.get(row.id);
    // 编号会重发：排名次以后这一行删掉了，同一个编号可能已经是别的内容。
    return r && r.kind === row.kind && r.item === row.item ? [{ kind: r.kind, item: r.item, part: r.part, at: r.at, text: r.text, place: json<RowPlace>(r.place, {}), score }] : [];
  }));
}

/** `idleAt`：不要那时已经闲置的记忆（kernel/agent/run/idle-memories.ts）。 */
export const nearRows = (app: App, vector: Float32Array, query: NearQuery, idleAt?: string) =>
  readProcess(app, "vector").request<RowHit[][]>({ op: "near-rows", vector, query, idleAt }, 30_000);
