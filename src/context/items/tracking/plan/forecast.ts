import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { addWorkdays, dayOf, workdaysBetween } from "../days.ts";
import type { Board, Piece } from "./board.ts";
import { metIn } from "../signals/judge.ts";
import type { Need } from "./schema.ts";
import type { Link, Milestone } from "./store.ts";

/**
 * 里程碑到了没有，和按现在的计划哪天能到（docs/v2/loops/team-tracking.md 4.2、4.3）。只用各件的计划日期、先后关系和工作日历，
 * 没有日期的不猜。条件和提醒标准是同一套判法（../signals/judge.ts）。
 */
const wanted = (n: Need, board: Board): Piece[] => ("items" in n.who ? n.who.items.flatMap(id => board.get(id) ?? []) : [...board.values()].filter(p => p.tier === (n.who as { tier: string }).tier)).filter(p => p.over !== "dropped");
/** 做完的都算到了；没挂外部单子的看不到列和阶段，要做完才算。 */
const there = (p: Piece, n: Need) => p.over === "done" || !!n.when && !!p.facts && !!metIn(p.facts, n.when);

export type Progress = { met: number; total: number; left: string[] };
/** 每条要求各差哪几件。 */
export const needProgress = (n: Need, board: Board): Progress => { const all = wanted(n, board), left = all.filter(p => !there(p, n)); return { met: all.length - left.length, total: all.length, left: left.map(p => p.item.id) }; };
export const isReached = (m: Pick<Milestone, "needs">, board: Board) => m.needs.every(n => { const p = needProgress(n, board); return p.total > 0 && !p.left.length; });

export type Forecast = {
  /** 按现在的计划哪天能到；差的几件都没有日期时是 null。 */
  day: string | null;
  /** 比里程碑的日期晚几个工作日，0 是不晚；没写日期、算不出来是 null。 */
  late: number | null;
  /** 晚在哪一件。 */
  on: string | null;
  /** 没有日期的几件，这几件算不准。 */
  undated: string[];
};
/**
 * 一件最早哪天能好：自己计划的那天（已经过了就是今天），和要等的几件好了以后再过一段，取晚的。那一段是这一头上次排日期时
 * 排在上游之后几个工作日，所以上游拖几天，下游跟着晚几天；这一头自己改过日期就按新的算。
 */
export function forecaster(app: App, board: Board, links: Link[], now: Date) {
  // 一条线的几个里程碑多半说的是同一批事，同一件只推一遍。
  type Ready = { at: string; from: string } | null;
  const today = dayOf(app, now), seen = new Map<string, { ready: Ready; undated: Set<string> }>();
  // 只要到某一列、某个阶段的（`stage`），看现在这一段计划哪天过：截止那天是全做完，不拿来当。
  const planned = (id: string, stage: boolean) => (stage ? board.get(id)!.stageDue : board.get(id)!.due);
  async function ready(id: string, stage: boolean): Promise<{ ready: Ready; undated: Set<string> }> {
    const key = `${id} ${stage}`, known = seen.get(key);
    if (known) return known;
    const day = planned(id, stage), own = board.get(id)!.due, undated = new Set(day ? [] : [id]);
    seen.set(key, { ready: null, undated });
    let best: Ready = day ? { at: day < today ? today : day, from: id } : null;
    for (const l of links.filter(x => x.itemId === id)) {
      const up = board.get(l.waitsFor);
      if (!up || up.over) continue;
      const first = await ready(l.waitsFor, false), base = l.due === own ? l.upstreamDue ?? up.due : up.due;
      for (const x of first.undated) undated.add(x);
      if (!first.ready) continue;
      const at = await addWorkdays(app, first.ready.at, !stage && day && base && base < day ? await workdaysBetween(app, base, day) : 0);
      if (!best || at > best.at) best = { at, from: first.ready.from };
    }
    const found = { ready: best, undated };
    seen.set(key, found);
    return found;
  }
  return async (m: Pick<Milestone, "due" | "needs">): Promise<Forecast> => {
    const left = await seqFlatMap(m.needs, n => seqMap(needProgress(n, board).left, async id => ({ dated: !!planned(id, !!n.when), ...await ready(id, !!n.when) })));
    // 自己没有日期的那件，等的都好了以后还要多久不知道，不拿来当哪天能到。
    const last = left.flatMap(x => (x.dated ? x.ready! : [])).sort((a, b) => b.at.localeCompare(a.at))[0], late = last && m.due ? await workdaysBetween(app, m.due, last.at) : null;
    return { day: last?.at ?? null, late, on: late ? last.from : null, undated: [...new Set(left.flatMap(x => [...x.undated]))] };
  };
}
