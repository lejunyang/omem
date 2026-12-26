import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { privatelyHeld } from "../../../../kernel/identity/visibility/private.ts";
import { workdaysSince } from "../../../../kernel/runs/work-hours.ts";
import { signalKey } from "../push/changes.ts";
import { asksAbout } from "../push/nudge.ts";
import { postsSince } from "../push/posts.ts";
import { storedSignals, TEAM, type PastSignal } from "../signals/store.ts";
import { ACT_DAYS } from "./limits.ts";
import { movesSince } from "./rows.ts";

export type CountedSignal = Omit<PastSignal, "until"> & { itemId: string; until: string | null; tags: string[]; days?: number };
export type SignalKind = { key: string; name: string; source: string; times: CountedSignal[]; disputes: { itemId: string; at: string }[] };

/**
 * 一个空间从 `since` 起出现过的每条提醒，按哪一种分开，出现得多的在前（docs/v2/loops/team-tracking.md 第 14 节）。标记：
 * - `gone` 后来没有了（关掉、改过标准才没有的不算），`days` 是过了几个工作日；`pushed` 没有之前往群里说过；
 * - `acted` 5 个工作日内那件需求有了动静，或者提醒自己没有了；`due` 已经看得出有没有人管。
 */
export async function countSignals(app: App, spaceId: string, since: string, at: Date): Promise<SignalKind[]> {
  const stored = [...await storedSignals(app, spaceId)];
  const times = stored.flatMap(([itemId, { signals, past }]) => [...past, ...signals.map(s => ({ ...s, until: null }))].filter(s => s.seen >= since).map(s => ({ ...s, itemId })));
  const said = await all<{ item_id: string; signal: string; label: string; at: string }>(app.db, "select item_id,signal,label,at from signal_feedback where space_id=? and at>=? order by at desc", spaceId, since);
  const held = await privatelyHeld(app, "item", [...times.map(t => t.itemId), ...said.map(f => f.item_id)]), moved = await movesSince(app, spaceId, since);
  const told = (await postsSince(app, spaceId, since)).filter(p => p.state === "sent").flatMap(p => p.items.map(i => ({ ...i, at: p.sentAt! })));
  const kinds = new Map<string, SignalKind>();
  const of = (key: string, name: string, source: string) => kinds.get(key) ?? kinds.set(key, { key, name, source, times: [], disputes: [] }).get(key)!;
  // 新的在前，叫什么按最近一次的。
  for (const s of times.filter(t => !held.has(t.itemId)).sort((a, b) => b.seen.localeCompare(a.seen))) {
    const days = s.until && !s.off ? await workdaysSince(app, s.seen, s.until) : undefined, end = s.until ?? at.toISOString();
    const pushed = told.some(i => i.itemId === s.itemId && i.at <= end && (i.key === signalKey(s.itemId, s) || asksAbout(i.key, s)));
    const acted = days !== undefined && days <= ACT_DAYS || await moved(s.itemId, s.seen, ACT_DAYS);
    of(s.key, s.name, s.source).times.push({
      key: s.key, object: s.object, name: s.name, source: s.source, since: s.since, seen: s.seen, rule: s.rule, until: s.until, itemId: s.itemId, ...(days === undefined ? {} : { days }),
      tags: [...(days === undefined ? [] : ["gone"]), ...(pushed ? ["pushed"] : []), ...(acted ? ["acted"] : []), ...(acted || await workdaysSince(app, s.seen, end) > ACT_DAYS ? ["due"] : [])],
    });
  }
  for (const f of said.filter(f => !held.has(f.item_id))) of(f.signal, f.label, f.signal.startsWith(TEAM) ? "团队标准" : f.signal.split(":")[0]).disputes.push({ itemId: f.item_id, at: f.at });
  return [...kinds.values()].sort((a, b) => b.times.length - a.times.length);
}
