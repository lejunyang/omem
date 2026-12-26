import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { nameForOthers } from "../../../../core/users.ts";
import type { PluginAssessFacts } from "../../../../kernel/modules/plugins/types.ts";
import { getItem } from "../../store.ts";
import { rootOf } from "../../tree.ts";
import { itemWork } from "../../work/work.ts";
import { dayOf, daysUntil, workdaysFrom } from "../days.ts";
import { openWaits } from "../plan/store.ts";
import { basisOf, trackingOverview, type ObjectLine, type OverviewRow, type Person, type StageView } from "../overview.ts";
import type { Values } from "./schema.ts";

/**
 * 判断一件需求要用的事实（docs/v2/loops/team-tracking.md 2.3）：外部单子上的（总览已经读好了），和 omem 里记着的——在等谁、
 * 从群和文档里记下的卡点和解除、交给 AI 的编码到哪一步、多久没有新进展。宿主只备齐，不下判断；给插件 `assess` 的和给团队标准的是同一份。
 */
export type Kept = Omit<PluginAssessFacts["item"], "objects"> & { lastProgressAt: string };
const MAX_NOTES = 10;

/** omem 里记着的：一整个空间没结束的事项，或者只要其中一件（`only`）。 */
export async function keptFacts(app: App, spaceId: string, now: Date, only = ""): Promise<Map<string, Kept>> {
  const of = [spaceId, only, only] as const;
  // 哪些算进展和线的近况（members/line-overview.ts）是同一个口径，成员在问进度时回答过的也算。
  const moved = new Map((await all<{ item_id: string; at: string }>(app.db, `select e.item_id, max(e.at) at from item_events e join items i on i.id=e.item_id
    where i.space_id=? and (?='' or i.id=?) and i.status not in ('candidate','done','cancelled','expired')
      and e.kind not in ('auto','reminded','reminder-failed','expiry-review') and e.actor not in ('host','system')
      and (e.actor in ('user','owner','person') or e.source_refs <> '[]') group by e.item_id`, ...of)).map(r => [r.item_id, r.at]));
  const notes = new Map<string, Kept["notes"]>();
  for (const c of await all<{ item_id: string; type: string; origin: string; summary: string; at: string }>(app.db, `select c.item_id,c.type,c.origin,c.summary,c.at from item_changes c join items i on i.id=c.item_id
    where i.space_id=? and (?='' or i.id=?) and i.status not in ('candidate','done','cancelled','expired')
      and (c.type in ('blocker','resolved') and c.noise=0 and c.status<>'dismissed' or c.origin='member') order by c.at, c.id`, ...of)) {
    if (c.origin === "member" && c.at > (moved.get(c.item_id) ?? "")) moved.set(c.item_id, c.at);
    if (c.type === "blocker" || c.type === "resolved") notes.set(c.item_id, [...(notes.get(c.item_id) ?? []), { kind: c.type, text: c.summary, at: c.at } as const].slice(-MAX_NOTES));
  }
  const coded = new Set((await all<{ item_id: string }>(app.db, `select distinct m.item_id from item_materials m join items i on i.id=m.item_id join runs r on r.id=m.ref
    where i.space_id=? and (?='' or i.id=?) and i.status not in ('candidate','done','cancelled','expired') and m.kind='run' and r.kind='code'`, ...of)).map(r => r.item_id));
  const open = await all<{ id: string; title: string; waiting_on: string | null; due_at: string | null; updated_at: string }>(app.db, `select i.id,i.title,i.waiting_on,i.due_at,i.updated_at from items i
    where i.space_id=? and (?='' or i.id=?) and i.status not in ('candidate','done','cancelled','expired')`, ...of), waits = await openWaits(app, open.map(i => i.id), now);
  return new Map(await seqMap(open, async i => {
    const lastProgressAt = moved.get(i.id) ?? i.updated_at, before = waits.get(i.id);
    return [i.id, {
      dueAt: i.due_at, waitingOn: i.waiting_on?.startsWith("user:") ? await nameForOthers(app, i.waiting_on.slice(5)) : i.waiting_on,
      lastProgressAt, quietDays: await workdaysFrom(app, lastProgressAt, now), notes: notes.get(i.id) ?? [],
      coding: coded.has(i.id) ? (await itemWork(app, i)).map(w => ({ title: w.title, stage: w.stage, at: w.updatedAt })) : [],
      ...(before ? { waitsFor: before.map(({ title, since, days }) => ({ title, since, days })) } : {}),
    }] as const;
  }));
}

/** 一个空间的事项从 `since` 起每次有新进展是什么时候，先后排好，复盘用（../effects/）。算不算进展和上面 `moved` 是同一个口径，改时一起改。 */
export const progressSince = (app: App, spaceId: string, since: string) => all<{ item_id: string; at: string }>(app.db, `select e.item_id, e.at from item_events e join items i on i.id=e.item_id
  where i.space_id=? and e.at>=? and e.kind not in ('auto','reminded','reminder-failed','expiry-review') and e.actor not in ('host','system') and (e.actor in ('user','owner','person') or e.source_refs <> '[]')
  union all select c.item_id, c.at from item_changes c join items i on i.id=c.item_id where i.space_id=? and c.at>=? and c.origin='member' order by 2`, spaceId, since, spaceId, since);

/** 团队标准看的一件需求。`stages` 是现在的阶段，各带自己算得出的那几样；没有阶段的单子只看整件的。 */
export type Facts = { row: OverviewRow; kept: Kept; basis: ObjectLine[]; line: Person | null; blockers: string[]; values: Values; stages: { stage: StageView; values: Values }[]; today: string };
const person = async (app: App, userId: string): Promise<Person> => ({ id: userId, name: await nameForOthers(app, userId), userId });
/** 事项归谁，写成和单子上的人一样的样子。 */
export const ownerOf = (row: OverviewRow): Person[] => (row.owner ? [{ ...row.owner, userId: row.owner.id }] : row.unmatchedOwner ? [{ ...row.unmatchedOwner, userId: null }] : []);

/** 一个空间里没结束的需求，各自的事实。`rows` 是读好了的总览。 */
export async function spaceFacts(app: App, spaceId: string, now: Date, rowsGiven?: Awaited<ReturnType<typeof trackingOverview>>["rows"]): Promise<Facts[]> {
  const rows = rowsGiven === undefined ? (await trackingOverview(app, spaceId, null, now.getTime())).rows : rowsGiven;
  const kept = await keptFacts(app, spaceId, now);
  return seqFlatMap(rows, async row => {
    const k = kept.get(row.item.id);
    if (!k) return [];
    const basis = basisOf(row.objects);
    const dues = basis.flatMap(o => o.dueAt ?? []), due = dues.length ? dues.reduce((a, b) => (daysUntil(app, a, now) <= daysUntil(app, b, now) ? a : b)) : k.dueAt;
    const root = await rootOf(app, row.item.id), line = root === row.item.id ? null : await getItem(app, root);
    // 群里最后一次说解除之后又冒出来的才算还卡着。
    const after = k.notes.slice(k.notes.findLastIndex(n => n.kind === "resolved") + 1).map(n => n.text);
    const outside = basis.flatMap(o => o.blockers), blockers = [...outside.map(b => (b.waitingOn ? `${b.reason}，等${b.waitingOn}` : b.reason)), ...after];
    // 不是导入来的事项分不出哪张是主的，挂着的都算。
    const linked = [...row.objects.filter(o => !o.own).map(o => ({ kind: o.kind, key: o.key, status: o.status as string | null })), ...basis.flatMap(o => o.links.map(l => ({ kind: l.kind, key: l.key, status: null })))];
    const values: Values = {
      ...(row.stages.length ? { stage: row.stages.map(s => s.id), column: row.columns } : {}),
      ...(due ? { dueIn: daysUntil(app, due, now) } : {}), quietDays: k.quietDays, blocked: blockers.length > 0, waiting: !!k.waitingOn || !!k.waitsFor || outside.some(b => !!b.waitingOn),
      linked: [...new Set(linked.map(l => l.kind))], linkedStatus: [...new Set(linked.flatMap(l => (l.status ? [`${l.kind}/${l.status}`] : [])))],
      coding: k.coding.length ? [...new Set(k.coding.map(c => c.stage))] : ["none"],
    };
    return [{
      row, kept: k, basis, blockers, values, today: dayOf(app, now), line: line?.kind === "line" ? await person(app, line.userId) : null,
      stages: row.stages.map(stage => ({ stage, values: { ...values, stage: [stage.id], column: [stage.column],
        ...(stage.stayedDays === null ? {} : { stayedDays: stage.stayedDays }), ...(stage.due ? { stageDueIn: daysUntil(app, stage.due, now) } : {}) } })),
    }];
  });
}

export const CODING: Record<PluginAssessFacts["item"]["coding"][number]["stage"], string> = {
  coding: "正在写", reviewing: "评审中", peer: "在另一台设备上", assistant: "等助手处理", owner: "等人决定", done: "评审通过", applied: "已应用", discarded: "已丢弃",
};
const days = (n: number, over: string, left: string) => (n < 0 ? `${over}${-n} 天` : n ? `${left}${n} 天` : "就是今天");

/** 事实说成一行行话：一句话标准问模型的材料，提醒的依据，“不对”时留的样子，都是这一份。 */
export function factLines(app: App, f: Facts): Record<string, string[]> {
  const day = (at: string) => dayOf(app, at).slice(5).replace("-", "/");
  const { row, kept, values } = f, names = (list: Person[]) => list.map(p => p.name).join("、");
  const main = f.basis[0], release = f.basis.find(o => o.releaseAt)?.releaseAt;
  const lines: Record<string, string[]> = {
    "阶段": row.stages.map(s => [s.group ? `${s.label}（${s.group}）` : s.label, s.stayedDays !== null && `停了 ${s.stayedDays} 个工作日`, s.owners.length && `负责人 ${names(s.owners)}`, s.due && `计划 ${day(s.due)} 完成`].filter(Boolean).join("，")),
    "负责人": ownerOf(row).map(p => p.name),
    "日期": [values.dueIn !== undefined && `截止${days(values.dueIn as number, "已经过了 ", "还有 ")}`, release && `计划 ${day(release)} 上线`].filter(x => typeof x === "string"),
    "关联的单子": [...new Map([...f.basis.flatMap(o => o.links.map(l => [`${l.kind} ${l.key}`, `${l.kindLabel}《${l.title}》${l.status ? `：${l.status.label}` : ""}`] as const)),
      ...row.objects.filter(o => !f.basis.includes(o)).map(o => [`${o.kind} ${o.key}`, `${o.kindLabel}《${o.title}》：${o.statusLabel}`] as const)]).values()],
    "卡点": f.blockers, "在等": [...(kept.waitingOn ? [kept.waitingOn] : []), ...(kept.waitsFor ?? []).map(w => `「${w.title}」${w.days ? `，等了 ${w.days} 个工作日` : ""}`)],
    "已经解除的": kept.notes.filter(n => n.kind === "resolved").map(n => n.text).slice(-3),
    "交给 AI 的编码": kept.coding.map(c => `《${c.title}》${CODING[c.stage]}`),
    "新进展": [kept.quietDays ? `${kept.quietDays} 个工作日没有新进展` : "最近一个工作日里有新进展"],
    "单子现在的状态": [main.statusLabel],
  };
  return Object.fromEntries(Object.entries(lines).filter(([, l]) => l.length));
}
