/**
 * 需求上的提醒（src/context/items/tracking/signals/）：插件和团队自己的标准给的，叫什么、什么颜色都是他们定的。
 * 谁都没给就什么都不显示，不写“正常”。
 */
export type Signal = {
  key: string; name: string; label: string; detail: string | null; tone: "info" | "warn" | "danger"; source: string;
  people: { id: string; name: string; userId: string | null }[]; evidence: { text: string; url?: string }[];
  since: string; asOf: string | null; canDispute: boolean; disputed: boolean;
};
export const TONES: { value: Signal["tone"]; label: string }[] = [{ value: "danger", label: "红" }, { value: "warn", label: "黄" }, { value: "info", label: "蓝" }];
/** `.badge` 的颜色。 */
export const toneClass = (tone: Signal["tone"]) => (tone === "info" ? "accent" : tone);

type Flagged = { signals: Signal[] };
/** 按提醒筛：`any` 是有提醒的，别的是某一种。同一种在几件上写的字可以不同，这里用它的名字。 */
export function signalOptions(rows: Flagged[]) {
  const names = new Map(rows.flatMap(r => r.signals.map(s => [s.key, s.name] as const)));
  return [{ value: "", label: "有没有提醒都看" }, { value: "any", label: "有提醒的" }, ...[...names].map(([value, label]) => ({ value, label }))];
}
export const hasSignal = (r: Flagged, want: string) => !want || (want === "any" ? r.signals.length > 0 : r.signals.some(s => s.key === want));

// ---- 团队自己的标准（设置）--------------------------------------------------------------------------

export type Leaf = { field: string; op: string; value: string | boolean | string[] };
export type Part = Leaf | { not: Leaf };
export type Standard = {
  id: string; name: string; tone: Signal["tone"]; who: "stage" | "owner" | "line" | "role"; role?: string;
  when: { all: Part[] } | { any: Part[] } | null; ask: string | null;
};
export type Standards = { own: Standard[]; off: string[] };
type Choice = { id: string; label: string };
export type SignalOptions = {
  given: { key: string; label: string; source: string; object: string }[];
  problems: { source: string; object: string; error: string; count: number }[];
  canAsk: boolean; fields: { id: string; label: string; kind: "choice" | "number" | "flag" }[];
  choices: Record<string, Choice[]>; texts: Record<string, string>; roles: string[];
};
export type Trial = { hits: { id: string; title: string }[]; hidden: number; checked: number; failed: number };

export const WHO: { value: Standard["who"]; label: string }[] = [{ value: "stage", label: "现在这个阶段的负责人" }, { value: "owner", label: "需求的负责人" }, { value: "line", label: "所在线的主人" }, { value: "role", label: "单子上的某个角色" }];
export const whoText = (s: Standard) => `找${s.who === "role" ? `单子上的${s.role}` : WHO.find(w => w.value === s.who)!.label}`;

/** 编辑框里的一行条件：选哪样、怎么比、什么值。“不是”在这里和别的比法并排。 */
export type RuleRow = { field: string; op: "in" | "not" | "gte" | "lte" | "yes" | "no"; list: string[]; days: string };
export const OPS: Record<SignalOptions["fields"][number]["kind"], { value: RuleRow["op"]; label: string }[]> = {
  choice: [{ value: "in", label: "是" }, { value: "not", label: "不是" }], number: [{ value: "gte", label: "至少" }, { value: "lte", label: "最多" }], flag: [{ value: "yes", label: "有" }, { value: "no", label: "没有" }],
};
export const newRow = (kind: SignalOptions["fields"][number]["kind"], field: string): RuleRow => ({ field, op: OPS[kind][0].value, list: [], days: "" });
export function toRow(p: Part): RuleRow {
  if ("not" in p) return { field: p.not.field, op: "not", list: p.not.value as string[], days: "" };
  if (p.op === "in") return { field: p.field, op: "in", list: p.value as string[], days: "" };
  return p.op === "is" ? { field: p.field, op: p.value ? "yes" : "no", list: [], days: "" } : { field: p.field, op: p.op as "gte" | "lte", list: [], days: String(p.value) };
}
export function toPart(r: RuleRow): Part {
  if (r.op === "in" || r.op === "not") { const leaf = { field: r.field, op: "in", value: r.list }; return r.op === "not" ? { not: leaf } : leaf; }
  return r.op === "yes" || r.op === "no" ? { field: r.field, op: "is", value: r.op === "yes" } : { field: r.field, op: r.op, value: String(r.days).trim() };
}
export const rowDone = (r: RuleRow) => (r.op === "in" || r.op === "not" ? r.list.length > 0 : r.op === "yes" || r.op === "no" || /^-?\d{1,4}$/.test(String(r.days).trim()));

const quoted = (names: string[]) => names.map(n => `“${n}”`).join("、");
/** 标准改了什么。`given` 是插件的提醒叫什么。 */
export function standardsText(before: Standards, after: Standards, given: (key: string) => string) {
  const plus = (a: string[], b: string[]) => b.filter(x => !a.includes(x)), ids = (s: Standards) => s.own.map(x => x.id);
  const added = after.own.filter(s => !ids(before).includes(s.id)), gone = before.own.filter(s => !ids(after).includes(s.id));
  const changed = after.own.filter(s => { const old = before.own.find(x => x.id === s.id); return old && JSON.stringify(old) !== JSON.stringify(s); });
  const off = plus(before.off, after.off), on = plus(after.off, before.off);
  return `提醒标准：${[
    added.length && `加了${quoted(added.map(s => s.name))}`, gone.length && `去掉${quoted(gone.map(s => s.name))}`, changed.length && `改了${quoted(changed.map(s => s.name))}`,
    off.length && `关掉插件的${quoted(off.map(given))}`, on.length && `重新打开插件的${quoted(on.map(given))}`,
  ].filter(Boolean).join("；") || "调了先后"}`;
}
