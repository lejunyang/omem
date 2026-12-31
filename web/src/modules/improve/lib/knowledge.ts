import { refAction } from "../../../lib/refs";
import { get } from "../../../api";

export type Ref = { kind: "source" | "memory" | "page"; id: string; from?: number; to?: number };
export type LabelInfo = {
  id: string; caseId: string; edition: number; family: string; state: "draft" | "reviewed"; query: string; stale: boolean;
  critical: boolean; diagnostic: boolean; mode: "search" | "work";
};
export type Delivery = { returned: string; echoed: string; firstRead: number | null };
export type Label = LabelInfo & {
  delivery?: { compact: number; restored: number; chars: number; results: (Delivery | null)[] };
  turn: string; at: string; note: string; asOf: string; origin: "manual" | "cited" | "opened" | "selected" | "independent";
  key: { required: { label: string; anyOf: Ref[] }[]; gap: boolean; distractors: Ref[] };
  evidence: { title: string; revision: string; savedRevision: string; space: string; notice?: string }[];
};
export type LabelRow = Label | { id: string; edition: number; unavailable: true };
export type Cohort = { name: string; edition: number; purpose: "debug" | "holdout"; id: string; revisions: string[] };
export type World = { id: string; name: string; at: string };
export const methods = [
  { label: "A · 当前检索", value: "index" }, { label: "B · 精确对象", value: "exact" },
  { label: "C · 用途和问法", value: "usage" }, { label: "D · 再查引用", value: "linked" },
  { label: "C · 只加口径", value: "definitions" }, { label: "C · 只加 Wiki 和案例", value: "wiki" },
  { label: "C · 只加工作成果", value: "products" },
  { label: "B 加引用", value: "relations" }, { label: "只用全文", value: "text" },
];
export type Head = { id: string; at: string; settings: { world?: string; at?: string; arm: string; moment: string } };
type Scores = { entries?: number; linked?: number; originalAt?: number | null; entryAt?: number | null; objectAt: number | null; firstAt: number | null; ranks: (number | null)[]; distractions: (number | null)[]; returned: number; complete10: boolean | null };
export type Row = { revision: string; ms: number; label?: Label; result: Scores | null; previous?: Scores | null; reason?: string; stages?: string[] };
type Changes = { gains: string[]; losses: string[]; difference: { low: number; high: number; told: boolean } | null };
export type Report = Head & {
  rows: Row[]; baseline?: string; totals: { tested: number; objects3: number; complete10: number; skipped: number; negative: number; empty: number; p95Ms: number | null };
  comparison?: { paired: number; complete10: Changes; objects3: Changes };
};
const causes: Record<string, string> = {
  access: "原题或依据不可读", revision: "依据已变化，待核实", history: "没有对应时点的冻结副本", scope: "阅读范围或身份不符",
  process: "过程记录请用工作文件专查", timeout: "检索超时", partial: "部分通道未完成", error: "检索出错", missing: "没有独立预期", changed: "评测中材料或权限变化",
};
export const skipped = (row: Row) => causes[row.reason ?? ""] || "无法评分";
export const rank = (n: number | null | undefined) => n ? "第 " + n + " 位" : "未找到";
export const refText = (r: Ref) => (r.kind === "source" ? "src:" : r.kind === "memory" ? "mem:" : "page:") + r.id +
  (r.from ? "#L" + r.from + "-L" + (r.to ?? r.from) : "");
export const see = (r: Ref) => refAction(refText(r))?.();
export function readRefs(text: string): Ref[] {
  return text.split("\n").map(s => s.trim()).filter(Boolean).map(line => {
    const m = /^(src|page|mem):([^#\s]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(line);
    if (!m || m[3] && m[1] !== "src") throw new Error("请检查引用格式，每行写一个材料行段、页面或记忆编号");
    return { id: m[2], kind: m[1] === "src" ? "source" : m[1] === "page" ? "page" : "memory",
      ...(m[3] ? { from: Number(m[3]), to: Number(m[4] ?? m[3]) } : {}) };
  });
}

export async function allPages<T>(path: string) {
  const rows: T[] = [];
  let worlds: World[] = [];
  for (let offset = 0; ; offset += 50) {
    const page = await get<{ items: T[]; more: boolean; worlds?: World[] }>(`/api/evals/${path}?offset=${offset}`);
    if (!offset && page.worlds) worlds = page.worlds;
    rows.push(...page.items);
    if (!page.more) return { rows, worlds };
  }
}
