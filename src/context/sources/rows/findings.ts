import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { andNot, type SkipRule, sourceColumns } from "../../search/context-off.ts";
import { searchRows } from "../../search/read-process.ts";
import { registerRowKind, rowKind, type RowPlace } from "../../search/rows/kinds.ts";
import { nearRows } from "../../search/rows/near.ts";
import { indexItems, reconcileRows } from "../../search/rows/store.ts";
import { terms } from "../../search/tokenize.ts";

/**
 * 凭整理时写下的一句话找材料（docs/v2/context/recall.md 第 5 节）。群聊的原文很少用得上提问的词，写它的那句整理结果
 * （findings.ts）有。问题和这些句子比，给回来的是一句话引用的那几行所在的片段。
 */
const KIND = "findings";
/** 只看最近这么多天的，再早的行连同向量由对账删掉（search/rows/store.ts）。 */
const DAYS = 90;
/** 比这还远的说明不了什么。 */
const NEAR = 0.45;
/** 结果里这句话怎么开头，后面跟着写下它的那天。 */
export const NOTED = "整理结果（";

const inJson = "in (select value from json_each(?))";
const since = () => new Date(Date.now() - DAYS * 86_400_000).toISOString();

type FindingRow = { id: string; source_id: string; space_id: string; topic: string | null; summary: string; refs: string; created_at: string };
/** 第一处引用这份材料的几行。 */
function placeOf({ source_id: source, refs }: FindingRow): RowPlace {
  const cited = json<string[]>(refs, []), own = cited.filter((r) => r.startsWith(`src:${source}#`));
  const lines = own.map((r) => /#L(\d+)(?:-L?(\d+))?$/.exec(r)).find((m) => m !== null);
  return { source, ...(lines && { from: Number(lines[1]), to: Number(lines[2] ?? lines[1]) }), ...(own.length < cited.length && { others: true }) };
}

registerRowKind({
  kind: KIND,
  label: "整理结果",
  get versions() {
    return `select f.id, '1:' || f.source_id || ':' || s.space_id || ':' || f.updated_at version from source_findings f join sources s on s.id = f.source_id
      where f.superseded_at is null and f.retracted = 0 and s.deleted_at is null and f.created_at >= '${since().slice(0, 10)}'`;
  },
  items: async (app, ids) => (await all<FindingRow>(app.db, `select f.id, f.source_id, s.space_id, f.topic, f.summary, f.refs, f.created_at
      from source_findings f join sources s on s.id = f.source_id where f.id in (select value from json_each(?))`, JSON.stringify(ids)))
    .map((f) => ({ id: f.id, kind: KIND, spaceId: f.space_id, at: f.created_at, title: f.topic ?? "", rows: [{ part: "note", text: f.summary, place: placeOf(f) }] })),
});

/** 写了、改了或者标错了以后，在同一个事务里调。 */
export const reindexFindings = (app: App, ...ids: string[]) => indexItems(app, KIND, ids);
/** 材料换了空间，说它的几条跟着换。别的由对账补上。 */
export const moveFindings = (app: Pick<App, "db">, sourceId: string, spaceId: string) =>
  run(app.db, "update search_rows set space_id = ? where kind = 'findings' and item in (select id from source_findings where source_id = ?)", spaceId, sourceId);

/** 别处的库合过来以后整张对一遍：新来的、换了空间的、被擦成空的都跟上。 */
export const reconcileFindings = (app: App) => reconcileRows(app, Infinity, [rowKind(KIND)]);

export type FindingOptions = {
  limit: number; spaces?: readonly string[];
  /** 只要说这几份材料的。 */
  sourceIds?: readonly string[];
  /** 这次不查的材料（search/context-off.ts）。 */
  skip?: readonly SkipRule[];
};
/** `said`：那句话。它还引用了别的材料时没有，提问的人未必看得到那一份。 */
export type FindingHit = { chunkId: number; said?: string };
type Cited = { holder: string; source_id: string; line_start: number; line_end: number; cur_start: number | null; cur_end: number | null; state: string };
type Passage = { id: number; source_id: string; line_start: number; line_end: number };

export async function findingMatches(app: App, vector: Float32Array, o: FindingOptions): Promise<FindingHit[]> {
  const among = (column: string, ids?: readonly string[]) => ({ sql: ids ? ` and ${column} ${inJson}` : "", params: ids ? [JSON.stringify(ids)] : [] });
  const only = [among("s.space_id", o.spaces), among("s.id", o.sourceIds), andNot(o.skip ?? [], sourceColumns("s"))];
  // 好几句说的是同一段：多取几倍，一段只留一条以后还够数。
  const [near] = await nearRows(app, vector, {
    lanes: [{ kinds: [KIND], parts: ["note"], limit: o.limit * 4 }], spaces: o.spaces, floor: NEAR, skip: [{ kind: KIND, before: since() }],
    keep: {
      sql: `select f.id from source_findings f join sources s on s.id = f.source_id
        where f.id ${inJson} and f.superseded_at is null and f.retracted = 0 and s.deleted_at is null${only.map((c) => c.sql).join("")}`,
      params: only.flatMap((c) => c.params),
    },
  });
  if (!near.length) return [];
  // 引用的那几行现在在哪（links/cite-anchors.ts）。后来改过、没了的不要：那句话说的已经不是现在的内容。
  const cited = new Map((await searchRows<Cited>(app, "findings.cited",
    "select holder, source_id, line_start, line_end, cur_start, cur_end, state from cite_anchors where holder in (select 'sf:' || value from json_each(?))", JSON.stringify(near.map((n) => n.item))))
    .map((c) => [`${c.holder} ${c.source_id} ${c.line_start}-${c.line_end}`, c]));
  const standing = near.flatMap(({ item, at, text, place: { source, from, to, others } }) => {
    if (!source || !from || !to) return [];
    const now = cited.get(`sf:${item} ${source} ${from}-${to}`);
    if (now?.state === "changed" || now?.state === "gone") return [];
    return [{ source, ...(now?.state === "moved" && now.cur_start && now.cur_end ? { from: now.cur_start, to: now.cur_end } : { from, to }), text,
      said: others ? undefined : `${NOTED}${at.slice(5, 10)}）：${text.replace(/\s+/g, " ").trim()}` }];
  });
  const found = new Map<number, FindingHit>();
  for (let i = 0; i < standing.length && found.size < o.limit; i += o.limit) {
    const some = standing.slice(i, i + o.limit);
    const passages = await searchRows<Passage>(app, "findings.passages",
      "select id, source_id, line_start, line_end from chunks where source_id in (select value from json_each(?)) order by source_id, ord, id", JSON.stringify([...new Set(some.map((n) => n.source))]));
    const held = some.map((n) => ({ ...n, ids: covering(passages, n) }));
    // 一条长消息拆成的几片、搭着边的前后两片，盖住的行一样多：取用词和这句话重合最多的。
    const alike = held.flatMap((n) => (n.ids.length > 1 ? n.ids : []));
    const words = new Map(alike.length ? (await searchRows<{ id: number; text: string }>(app, "findings.words", "select id, text from chunks where id in (select value from json_each(?))", JSON.stringify(alike))).map((c) => [c.id, new Set(terms(c.text))]) : []);
    for (const { ids, text, said } of held) {
      const asked = [...new Set(terms(text))], shared = ids.map((id) => asked.filter((t) => words.get(id)?.has(t)).length);
      const chunkId = ids[shared.indexOf(Math.max(...shared))];
      if (chunkId !== undefined && !found.has(chunkId) && found.size < o.limit) found.set(chunkId, { chunkId, ...(said && { said }) });
    }
  }
  return [...found.values()];
}

/** 盖住这几行最多的一片，一样多的都给。 */
function covering(passages: readonly Passage[], { source, from, to }: { source: string; from: number; to: number }): number[] {
  const lines = (p: Passage) => Math.min(to, p.line_end) - Math.max(from, p.line_start) + 1;
  const held = passages.filter((p) => p.source_id === source && lines(p) > 0), most = Math.max(...held.map(lines));
  return held.filter((p) => lines(p) === most).map((p) => p.id);
}
