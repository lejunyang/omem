import type { App } from "../../../../core/app.ts";
import { all, run } from "../../../../core/db.ts";
import { json, sha256, stableJson } from "../../../../core/util.ts";
import type { Person } from "../overview.ts";
import { isSharedSpace } from "../../members/people.ts";
import type { Standard, Standards, Tone } from "./schema.ts";

/** 一件事项上现在有效的一条提醒，每轮由 round.ts 算好存进 `item_signals`；别处都从这里读，不再判断一遍。 */
export type Signal = {
  /** 哪一种：`<插件>:<提醒的 id>`，团队标准是 `team:<标准的 id>`。关掉、说不对都按它。 */
  key: string;
  /** 插件给的：说的是哪张单子（flow_objects 的 id），同一种在两张单子上算两条。上下级的两张说同一种算一条，记最先说的那张（round.ts 的 `once`）。 */
  object: string | null;
  /** 这一种叫什么；`label` 是这一次写的字，插件可以写得更细。 */
  name: string; label: string; detail: string | null; tone: Tone;
  /** 谁给的：插件的名字，或“团队标准”。 */
  source: string;
  /** 找谁：提醒里写的人，没写就是当前阶段的负责人，再没有就是事项的负责人。 */
  people: Person[];
  evidence: { text: string; url?: string }[];
  since: string;
};
export const TEAM = "team:";
/** 存着的比给人看的多两样，复盘用（../effects/）：第一次看到它是什么时候（插件给的 `since` 可以更早），团队标准当时的写法。 */
export type KeptSignal = Signal & { seen: string; rule?: string };
export const ruleOf = (s: Pick<Standard, "when" | "ask">) => sha256(stableJson([s.when, s.ask])).slice(0, 16);
/** 现在还在给这一条：插件的没关掉，团队的标准还在，而且没改过。 */
export const stillGiven = ({ own, off }: Standards) => ({ key, rule }: Pick<KeptSignal, "key" | "rule">) => (key.startsWith(TEAM) ? own.some(s => TEAM + s.id === key && ruleOf(s) === rule) : !off.includes(key));
/** 已经没有了的一条。`off`：关掉了、去掉了或者改过标准才没有的，不是那件事解决了。 */
export type PastSignal = Pick<KeptSignal, "key" | "object" | "name" | "source" | "since" | "seen" | "rule"> & { until: string; off?: true };
/** 留多久，比复盘能选的最长一段（半年）多一点。 */
const PAST_MS = 200 * 86_400_000;
/** 刚没有的几条接到以前的后面。 */
export const endSignals = (past: PastSignal[], gone: KeptSignal[], at: string, given: (s: KeptSignal) => boolean): PastSignal[] => [
  ...past.filter(p => Date.parse(at) - Date.parse(p.until) < PAST_MS),
  ...gone.map(s => ({ key: s.key, object: s.object, name: s.name, source: s.source, since: s.since, seen: s.seen, ...(s.rule ? { rule: s.rule } : {}), until: at, ...(given(s) ? {} : { off: true as const }) })),
];
export const sameSignal = (a: Pick<Signal, "key" | "object">, b: Pick<Signal, "key" | "object">) => a.key === b.key && a.object === b.object;

/** 一句话标准上次的回答：凭什么事实、什么时候问的；`failedAt` 是上次没问成的时间。 */
export type Judged = { facts?: string; at?: string; failedAt?: string; answers: Record<string, { ask: string; yes: boolean; sure: number }> };
type Row = { item_id: string; signals: string; judged: string };
/** `past` 和 `judged` 存在同一列里。 */
export type Stored = { signals: KeptSignal[]; judged: Judged; past: PastSignal[] };
export const storedSignals = async (app: App, spaceId: string) => new Map((await all<Row>(app.db, "select s.item_id,s.signals,s.judged from item_signals s join items i on i.id=s.item_id where i.space_id=?", spaceId))
  .map(r => {
    const { past = [], ...judged } = json<Judged & { past?: PastSignal[] }>(r.judged, { answers: {} });
    return [r.item_id, { signals: json<KeptSignal[]>(r.signals, []), judged, past }] as const;
  }));
export const NOTHING: Stored = { signals: [], judged: { answers: {} }, past: [] };
export async function saveSignals(app: App, itemId: string, { signals, judged, past }: Stored, at: string) {
  const row = [JSON.stringify(signals), JSON.stringify({ ...judged, past }), at, itemId];
  if (!(await run(app.db, "update item_signals set signals=?,judged=?,updated_at=? where item_id=?", ...row)).changes)
    await run(app.db, "insert into item_signals(signals,judged,updated_at,item_id) values(?,?,?,?)", ...row);
}

/** 单子现在读不到时，一条提醒是凭哪时候的数据。人挂上的读不到，这件事项的全算；自动跟上的（../linked.ts）只算它自己说的那几条。 */
async function staleSince(app: App, spaceId: string) {
  const rows = await all<{ item_id: string; ref: string; via: string | null; read_at: string | null }>(app.db, `select m.item_id,m.ref,m.via,o.read_at from flow_objects o join item_materials m on m.ref=o.id and m.kind='object' join items i on i.id=m.item_id
    where i.space_id=? and o.unreadable_at is not null and o.read_at is not null order by o.read_at`, spaceId);
  return (itemId: string, s: Pick<Signal, "object">) => rows.find(r => r.item_id === itemId && (!r.via || r.ref === s.object))?.read_at ?? null;
}

export type SignalView = Signal & {
  /** 单子现在读不到时，是凭哪时候读到的数据；读得到是 null。 */
  asOf: string | null;
  /** 这个人能不能说它不对（团队空间里），说过没有。 */
  canDispute: boolean; disputed: boolean;
};
/**
 * 给这个人看的提醒。`open` 是他打不打得开这件事项：打不开的只给叫什么、谁给的、从什么时候起，说明、依据和找谁里可能有
 * 群里说的话和挂着的别的单子。
 */
export async function signalViewer(app: App, spaceId: string, reader: string | null) {
  const stored = await storedSignals(app, spaceId), stale = await staleSince(app, spaceId), canDispute = await isSharedSpace(app, spaceId);
  const said = new Set(reader && canDispute ? (await all<{ item_id: string; signal: string; at: string }>(app.db, "select item_id,signal,max(at) at from signal_feedback where space_id=? and user_id=? group by item_id,signal", spaceId, reader))
    .flatMap(f => (stored.get(f.item_id)?.signals ?? []).filter(s => s.key === f.signal && s.since <= f.at).map(s => `${f.item_id} ${s.key}`)) : []);
  return (itemId: string, open: boolean): SignalView[] => (stored.get(itemId)?.signals ?? []).map(({ seen: _seen, rule: _rule, ...s }) => ({
    ...s, ...(open ? {} : { detail: null, people: [], evidence: [], object: null }), asOf: stale(itemId, s), canDispute, disputed: said.has(`${itemId} ${s.key}`),
  }));
}

/** 一个空间里现在有效的提醒，各找谁（`people`）。`asOf` 同上：读不到时推不推由推送定。推送从这里取（docs/v2/loops/team-tracking.md 5.2）。 */
export async function activeSignals(app: App, spaceId: string): Promise<{ itemId: string; signal: Signal; asOf: string | null }[]> {
  const stale = await staleSince(app, spaceId);
  return [...await storedSignals(app, spaceId)].flatMap(([itemId, { signals }]) => signals.map(signal => ({ itemId, signal, asOf: stale(itemId, signal) })));
}
