import { day } from "./overview.js";
import type { Signal } from "./signals.js";

/**
 * 大需求的计划（`GET /api/tracking/-/lines/:id/plan`，src/context/items/tracking/plan/view.ts）和拆分表
 * （src/context/items/tracking/breakdown/schema.ts）在线页上怎么读、怎么改。日期都是服务端按现在的计划推的，这里只写成话。
 */
export type Named = { id: string; title: string | null; canOpen: boolean };
type ColumnGoal = { all: [{ field: "column"; op: "in"; value: string[] }] };
/** `when` 空着是要做完；看板列以外的写法只照着显示，改不了。 */
export type Need = { who: { items: string[] } | { tier: string }; when: ColumnGoal | Record<string, unknown> | null };
export type Milestone = {
  id: string; name: string; due: string | null; reachedAt: string | null; met: number; total: number;
  needs: (Need & { text: string; met: number; total: number; left: Named[] })[];
  plan: { day: string | null; late: number | null; on: Named | null; undated: Named[] } | null;
};
export type PlanRow = Named & {
  mine: boolean; over: "done" | null; owner: string | null; tier: string | null; due: string | null;
  stages: { id: string; label: string; stayedDays: number | null }[]; signals: Signal[]; ticket: { kindLabel: string; key: string; link: string } | null;
  readAt: string | null; unreadable: boolean; waits: (Named & { days: number; origin: string; removable: boolean })[]; waitingOn: string | null; blocks: Named[];
};
export type Choice = { id: string; label: string };
export type Choices = { columns: Choice[]; stages: Choice[]; tiers: Choice[]; people: { id: string; name: string }[] };
export type LinePlan = {
  milestones: Milestone[]; rows: PlanRow[]; hidden: number; columns: { name: string; count: number }[]; moved: number; open: number;
  blocking: (Named & { days: number; waits: Named[] })[]; can: { edit: boolean };
  /** 只给线的主人和代理负责人。 */
  breakdown?: { proposal: { id: string; rows: number } | null; run: { id: string; status: string } | null };
  fold?: { id: string; title: string } | null; choices?: Choices;
};

export const nameOf = (n: Named) => n.title ?? "一件你看不到的事";
const quoted = (list: Named[]) => `${list.slice(0, 3).map(n => `「${nameOf(n)}」`).join("")}${list.length > 3 ? `等 ${list.length} 件` : ""}`;
/** 里程碑下面那一句：到了几件，按现在的计划哪天、晚在哪。不写正常不正常。 */
export function planText(m: Milestone, now = Date.now()): { text: string; late: boolean } {
  if (m.reachedAt) return { text: `${day(m.reachedAt, now)} 达成`, late: false };
  const { plan } = m, undated = plan?.undated.length ? `有 ${plan.undated.length} 件没有日期，算不准` : "";
  const when = plan?.day ? `按现在的计划 ${day(plan.day, now)} 能到${plan.late ? `，晚 ${plan.late} 个工作日，晚在${quoted([plan.on!])}` : ""}` : "";
  return { text: [when, undated].filter(Boolean).join("；"), late: !!plan?.late };
}
export const blockingText = (b: LinePlan["blocking"][number]) => `「${nameOf(b)}」挡住了${quoted(b.waits)}${b.days ? `，${b.days} 个工作日了` : ""}`;
/** 拆到哪一步了；没拆过是空的。 */
export function breakdownText(b: LinePlan["breakdown"]): string {
  if (b?.proposal) return `助手给了一张拆分表，新拆 ${b.proposal.rows} 件。改好再确认，确认了一次建好。`;
  if (b?.run && ["queued", "running"].includes(b.run.status)) return "助手在读需求文档和群里的讨论，拆好会放在这里等你确认。";
  // 交过表的那次不会到这里（breakdown/state.ts）。
  return b?.run?.status === "done" ? "助手看完材料，没有交拆分表，还缺什么它写在运行里。" : b?.run ? "上次没有拆成。" : "";
}

// ---- 到哪算达成 ---------------------------------------------------------------------------------

/** 选一列就是到了这一列或更靠后的都算：单子可能很快就走过去了。 */
export const goalOptions = (columns: Choice[]) => [{ value: "", label: "都要做完" }, ...columns.map((c, i) => ({ value: c.id, label: `到“${c.label}”${i < columns.length - 1 ? "或更后面" : ""}` }))];
export const from = (columns: Choice[], id: string) => columns.slice(columns.findIndex(c => c.id === id)).map(c => c.id);
export const whenOf = (columns: Choice[], goal: string): Need["when"] => (goal ? { all: [{ field: "column", op: "in", value: from(columns, goal) }] } : null);
/** 是哪个选项；不是这里写得出来的是 null。 */
export function goalOf(columns: Choice[], when: Need["when"]): string | null {
  if (!when) return "";
  const found = columns.find(c => JSON.stringify(whenOf(columns, c.id)) === JSON.stringify(when));
  return found?.id ?? null;
}

// ---- 拆分表 -------------------------------------------------------------------------------------

export const BREAKDOWN_KIND = "line-breakdown";
export type Row = { key: string; item: string | null; title: string; detail: string; owner: string | null; tier: string | null; due: string | null; waits: string[]; milestone: string | null; basis: string[] };
export type Stone = { key: string; id: string | null; name: string; due: string | null; columns: string[] };
export type Table = { rows: Row[]; milestones: Stone[] };
export const tableOf = (change: unknown): Table => { const { rows, milestones } = JSON.parse(JSON.stringify(change)) as Table; return { rows, milestones }; };
const fresh = (prefix: string, taken: { key: string }[]) => { let n = 1; while (taken.some(t => t.key === `${prefix}${n}`)) n++; return `${prefix}${n}`; };
export const addRow = (t: Table) => { t.rows.push({ key: fresh("n", t.rows), item: null, title: "", detail: "", owner: null, tier: null, due: null, waits: [], milestone: null, basis: [] }); };
export const addStone = (t: Table) => { t.milestones.push({ key: fresh("m", t.milestones), id: null, name: "", due: null, columns: [] }); };
/** 去掉一行，别的行不再等它。 */
export function dropRow(t: Table, key: string) {
  t.rows = t.rows.filter(r => r.key !== key);
  for (const r of t.rows) r.waits = r.waits.filter(k => k !== key);
}
export function dropStone(t: Table, key: string) {
  t.milestones = t.milestones.filter(m => m.key !== key);
  for (const r of t.rows) if (r.milestone === key) r.milestone = null;
}
/** 这一行能等哪几行：已经直接或间接在等它的不列，免得绕成一圈。 */
export function waitable(t: Table, key: string): Row[] {
  const behind = new Set([key]);
  for (let more = true; more;) { more = false; for (const r of t.rows) if (!behind.has(r.key) && r.waits.some(k => behind.has(k))) { behind.add(r.key); more = true; } }
  return t.rows.filter(r => !behind.has(r.key));
}
/** 还不能确认的原因；能确认是空的。 */
export function tableProblem(t: Table): string {
  const name = (r: Row) => (r.title.trim() ? `「${r.title.trim()}」` : `第 ${t.rows.indexOf(r) + 1} 行`);
  const untitled = t.rows.find(r => !r.title.trim()), nobody = t.rows.find(r => !r.item && !r.owner), stone = t.milestones.find(m => !m.name.trim()), empty = t.milestones.find(m => !t.rows.some(r => r.milestone === m.key));
  if (untitled) return `${name(untitled)}还没写标题`;
  if (nobody) return `${name(nobody)}还没选谁来做`;
  if (stone) return "有一个里程碑还没起名字";
  return empty ? `里程碑“${empty.name}”下面一件都没有：给几件选上，或者去掉它` : "";
}
/** 和助手给的比，改了什么，一句话；没改是空的。 */
export function tableChanges(before: Table, after: Table): string {
  const was = new Map(before.rows.map(r => [r.key, JSON.stringify(r)])), kept = after.rows.filter(r => was.has(r.key));
  const parts = [[after.rows.length - kept.length, "加了"], [kept.filter(r => was.get(r.key) !== JSON.stringify(r)).length, "改了"], [before.rows.length - kept.length, "去掉了"]].filter(([n]) => n).map(([n, what]) => `${what} ${n} 件`);
  return [...parts, ...(JSON.stringify(before.milestones) !== JSON.stringify(after.milestones) ? ["改了里程碑"] : [])].join("，");
}
