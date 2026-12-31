import { dayKey } from "../../../lib/time.js";
import { hasSignal, type Signal } from "./signals.js";

/**
 * 团队跟踪的总览（`GET /api/tracking/:space/overview`，src/context/items/tracking/overview.ts）怎么读：
 * 停了几天、负责人怎么写、关联的单子、分列和筛选。阶段的名字照外部系统原样，不在这里下判断。
 */
export type Person = { id: string; name: string; userId: string | null };
export type Stage = { id: string; label: string; group: string | null; since: string | null; due: string | null; owners: Person[]; column: string; stayedDays: number | null };
type Status = { label: string; final: boolean };
export type Ticket = {
  id: string; kind: string; kindLabel: string; key: string; title: string; link: string; own: boolean;
  statusLabel: string; final: boolean; stages: Stage[]; dueAt: string | null; releaseAt: string | null;
  blockers: { reason: string; waitingOn?: string; since?: string }[];
  /** 跟着哪张单子自动挂上的，有人挂的为 null；`leftOut` 是它关联的里面，到了上限还没跟的有几张。 */
  follows: { id: string; kindLabel: string; title: string } | null; leftOut: number;
  links: { kind: string; kindLabel: string; key: string; title: string; url: string | null; status: Status | null }[];
  readAt: string | null; unreadable: { since: string; error: string } | null;
};
export const approvalStates: Record<string, string> = {
  pending: "未到验收", stale: "验收待复核", stopped: "已停止", assign: "待指派", review: "待验收", passed: "验收通过", failed: "验收未通过",
};
export type RequestSummary = {
  inspectionVersion?: string;
  reviews?: { id: string; stage: string; status: string; reviewer: { id: string; name: string } | null }[];
  acceptedAt: string;
  current: { id: string; name: string; state: string; assignee: { id: string; name: string } | null }[];
  round?: number;
};
export type Row = {
  request?: RequestSummary;
  item: { id: string; title: string; canOpen: boolean; canEdit: boolean; status: string | null; dueAt: string | null; parentId: string | null };
  owner: { id: string; name: string } | null; unmatchedOwner: { id: string; name: string } | null;
  stages: Stage[]; columns: string[]; objects: Ticket[]; readAt: string | null; unreadable: boolean; signals: Signal[];
  /** 还没看过这件时是 null；`id` 空而 `by` 是 `model` 是拿不准；`missing` 是编号已经不在清单里。 */
  tier: { id: string | null; label: string | null; by: string | null; byLabel: string; at: string; missing: boolean } | null;
};
export type Column = { key: string; name: string };
export type Overview = { columns: Column[]; rows: Row[]; hasSources: boolean; tiers: { id: string; label: string }[] };

/** 只有日期的就是那一天，不按时区挪；带时刻的按设置的时区算。 */
const dayOf = (at: string) => (/^\d{4}-\d{2}-\d{2}$/.test(at) ? at : dayKey(at));
/** 从那天到现在过了几天。 */
export const daysSince = (at: string, now = Date.now()) => Math.round((Date.parse(dayKey(now)) - Date.parse(dayOf(at))) / 86_400_000);
/** 按工作日，周末和节假日不算；数是服务端按节假日表算的，和提醒标准里的是同一个。 */
export function stayed(s: Pick<Stage, "since" | "stayedDays">, now = Date.now()) {
  if (!s.since) return "";
  if (daysSince(s.since, now) <= 0) return "今天到的";
  return s.stayedDays ? `停了 ${s.stayedDays} 个工作日` : "还没过一个工作日";
}
/** “12/30”，不是今年的带年份。 */
export function day(at: string, now = Date.now()) {
  const [y, m, d] = dayOf(at).split("-");
  return `${y === dayKey(now).slice(0, 4) ? "" : `${y}/`}${m}/${d}`;
}

/** 这一行自己的那张单子；事项不是导入来的，取先挂上的那张。 */
export const mainTicket = (r: Row): Ticket | undefined => r.objects.find(o => o.own) ?? r.objects[0];
export const dueOf = (r: Row) => mainTicket(r)?.dueAt ?? r.item.dueAt;
export const ownerText = (r: Row) => (r.unmatchedOwner ? `${r.unmatchedOwner.name}（未对应）` : r.owner?.name ?? "没写负责人");
const ownerKey = (r: Row) => (r.unmatchedOwner ? `x:${r.unmatchedOwner.id}` : r.owner?.id ?? "");
export function ownerOptions(rows: Row[]) {
  const seen = new Map(rows.map(r => [ownerKey(r), ownerText(r)]));
  for (const r of rows) for (const { assignee } of r.request?.current ?? []) {
    if (assignee) seen.set("stage:" + assignee.id, "当前阶段 · " + assignee.name);
  }
  for (const r of rows) for (const { reviewer } of r.request?.reviews ?? []) {
    if (reviewer) seen.set("review:" + reviewer.id, "本次验收 · " + reviewer.name);
  }
  return [...seen].map(([value, label]) => ({ value, label })).sort((a, b) => Number(!a.value) - Number(!b.value) || a.label.localeCompare(b.label, "zh"));
}

export type Related = {
  key: string; kindLabel: string; title: string; url: string | null; status: string | null;
  /** 现在读不到的原因；读得到、没挂上的是 null。 */
  lost: string | null;
  /** 跟着哪张单子自动挂上的；`id` 是摘掉它时用的编号。有人挂的、没挂上的都是 null。 */
  along: { id: string; of: string } | null;
};
/** 关联的单子：外部系统里连着的在前，再是事项上另外挂的。 */
export function related(r: Row): Related[] {
  const main = mainTicket(r), at = new Map(r.objects.map(o => [`${o.kind}:${o.key}`, o]));
  if (!main) return [];
  const along = (o: Ticket | undefined) => (o?.follows ? { id: o.id, of: o.follows.id === main.id ? o.follows.kindLabel : `${o.follows.kindLabel}《${o.follows.title}》` } : null);
  const linked = main.links.map(l => { const key = `${l.kind}:${l.key}`; return { key, kindLabel: l.kindLabel, title: l.title, url: l.url, status: l.status?.label ?? null, lost: at.get(key)?.unreadable?.error ?? null, along: along(at.get(key)) }; });
  const others = r.objects.filter(o => o !== main && !linked.some(l => l.key === `${o.kind}:${o.key}`));
  return [...linked, ...others.map(o => ({ key: `${o.kind}:${o.key}`, kindLabel: o.kindLabel, title: o.title, url: o.link || null, status: o.statusLabel, lost: o.unreadable?.error ?? null, along: along(o) }))];
}
/** 关联的单子里还有几张没跟。 */
export const leftOut = (r: Row) => r.objects.reduce((n, o) => n + o.leftOut, 0);
/** 外部系统自己记的卡点，一条一句。 */
export const blockers = (r: Row, now = Date.now()) => r.objects.flatMap(o => o.blockers).map(b =>
  [b.reason, b.waitingOn && `等${b.waitingOn}`, b.since && daysSince(b.since, now) > 0 && `${daysSince(b.since, now)} 天了`].filter(Boolean).join(" · "));
/** 同时在别的列里：“研发、测试”。 */
export const alsoIn = (r: Row, column: string, columns: Column[]) => r.columns.filter(c => c !== column).map(c => columns.find(x => x.key === c)?.name ?? c).join("、");

export const tierText = (t: Row["tier"]) => t?.label ?? (t?.missing ? "级别已不在清单里" : t?.by === "model" ? "级别没定下来" : "");
/** 编号都以字母开头，这两个不会和它们撞上。 */
const UNSET = "-", GONE = "?";
export function tierOptions(rows: Row[], tiers: Overview["tiers"]) {
  return [{ value: "", label: "全部级别" }, ...tiers.map(t => ({ value: t.id, label: t.label })), { value: UNSET, label: "没定的" },
    ...(rows.some(r => r.tier?.missing) ? [{ value: GONE, label: "已不在清单里的" }] : [])];
}
const inTier = (r: Row, tier: string) => !tier || (tier === UNSET ? !r.tier?.id : tier === GONE ? !!r.tier?.missing : r.tier?.id === tier);

const stagesOf = (r: Row) => [...r.stages.map(s => s.label), ...(r.request?.current.map(s => s.name) ?? [])];
export const stageOptions = (rows: Row[]) => [...new Set(rows.flatMap(stagesOf))]
  .sort((a, b) => a.localeCompare(b, "zh")).map(label => ({ value: label, label }));
const byOwner = (r: Row, owner: string) => owner === "any" || ownerKey(r) === owner ||
  r.request?.current.some(s => s.assignee && "stage:" + s.assignee.id === owner) ||
  r.request?.reviews?.some(s => s.reviewer && "review:" + s.reviewer.id === owner);
export type Filter = { column: string; stage?: string; approval?: string; owner: string; tier: string; signal: string; unreadable: boolean; q: string };
/** `owner` 为 `any` 不筛；空串是没写负责人的。`signal` 见 signals.ts。 */
export function filterRows(rows: Row[], f: Filter) {
  const q = f.q.trim().toLowerCase();
  return rows.filter(r => (!f.column || r.columns.includes(f.column)) && byOwner(r, f.owner) &&
    (!f.approval || (f.approval === "unknown" ? !!r.request && !r.request.reviews?.length : r.request?.reviews?.some(s => s.status === f.approval))) &&
    (!f.stage || stagesOf(r).includes(f.stage)) && inTier(r, f.tier) && hasSignal(r, f.signal) && (!f.unreadable || r.unreadable)
    && (!q || r.item.title.toLowerCase().includes(q) || r.objects.some(o => o.key.toLowerCase().includes(q))));
}
/** 看板从左到右；一次都没读到的没有阶段，单独放在最后。 */
export function lanes(columns: Column[], rows: Row[]) {
  const unread = rows.filter(r => !r.columns.length);
  return [...columns.map(c => ({ ...c, rows: rows.filter(r => r.columns.includes(c.key)) })), ...(unread.length ? [{ key: "", name: "还没读到", rows: unread }] : [])];
}
