/**
 * 判断记录（`GET /api/ai/decision/records`, src/kernel/asks/http/decision-records.ts）：一题一行，同一次判断的几题、
 * 几个模型共用 `group_id`。页面按判断分组，这里放分组、选项名、抽查结果的读法。
 */
import { DECISION_SCENES } from "../../../../../src/kernel/asks/decision-scenes";

export type DecisionLabel = "needed" | "unneeded" | "unclear";
export type DecisionRecord = {
  id: string; at: string; task: string; scene: string; questionId: string; question: string; model: string;
  tier: number | null; shadow: boolean; adopted: boolean; probabilities: Record<string, number>;
  choice: string; taken: string; threshold: number; label: DecisionLabel | null; labelWhy: string | null;
  runId: string | null; ref: string | null; group_id: string | null;
};
export type DecisionRecordDetail = DecisionRecord & { material: unknown };
export type DecisionGroup = { key: string; at: string; task: string; runId: string | null; rows: DecisionRecord[] };

export type LabelFilter = "" | "needed" | "unneeded" | "unclear" | "unlabelled";
export const LABEL_OPTIONS: { value: LabelFilter; label: string; title: string }[] = [
  { value: "", label: "全部", title: "不按抽查结果筛" },
  { value: "needed", label: "漏看", title: "事后发现其实需要你" },
  { value: "unneeded", label: "判对", title: "事后发现确实不需要你" },
  { value: "unclear", label: "不明确", title: "事后也说不清" },
  { value: "unlabelled", label: "没抽查", title: "还没有事后结果" },
];

export type RangeFilter = "today" | "7d" | "30d" | "all";
export const RANGE_OPTIONS: { value: RangeFilter; label: string; title?: string }[] = [
  { value: "today", label: "今天" },
  { value: "7d", label: "7 天" },
  { value: "30d", label: "30 天" },
  { value: "all", label: "全部", title: "记录保留 90 天" },
];
export function rangeFrom(r: RangeFilter, now = new Date()) {
  if (r === "all") return undefined;
  if (r === "today") {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }
  return new Date(now.getTime() - (r === "7d" ? 7 : 30) * 86_400_000).toISOString();
}

/** One block per judgement, in the order the records came (newest first); a record without a group is a group of one. */
export function groupRecords(records: DecisionRecord[]): DecisionGroup[] {
  const groups: DecisionGroup[] = [];
  const by = new Map<string, DecisionGroup>();
  for (const r of records) {
    const key = r.group_id ?? `one:${r.id}`;
    let g = by.get(key);
    if (!g) {
      g = { key, at: r.at, task: r.task, runId: r.runId, rows: [] };
      by.set(key, g);
      groups.push(g);
    }
    g.rows.push(r);
    if (!g.runId && r.runId) g.runId = r.runId;
  }
  // Inside a judgement: question by question (in the order they first came), the deciding models before the shadows, by tier.
  for (const g of groups) {
    const order = new Map<string, number>();
    for (const r of g.rows) if (!order.has(r.questionId)) order.set(r.questionId, order.size);
    g.rows.sort((a, b) => order.get(a.questionId)! - order.get(b.questionId)! || Number(a.shadow) - Number(b.shadow) || (a.tier ?? 0) - (b.tier ?? 0));
  }
  return groups;
}

const CHOICE_NAMES: Record<string, string> = { yes: "是", no: "否" };
export const choiceName = (c: string) => CHOICE_NAMES[c] ?? c;

/** Options in a stable order: yes before no, then by probability. */
export function probabilityList(p: Record<string, number>) {
  const rank = (k: string) => (k === "yes" ? 0 : k === "no" ? 1 : 2);
  return Object.entries(p ?? {})
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v))
    .sort(([a, x], [b, y]) => rank(a) - rank(b) || y - x)
    .map(([key, value]) => ({ key, name: choiceName(key), value }));
}
export const probText = (v: number) => v.toFixed(2);

/** The answer that lets the task skip the cautious path (a scene's `risky`, a plan's stop answer). */
const riskyOf = (r: DecisionRecord) => (DECISION_SCENES as Record<string, { risky: string }>)[r.scene]?.risky ?? "no";
/** What the label means for this answer: whether letting it pass missed something, or the caution was not needed. */
export function labelText(r: Pick<DecisionRecord, "label" | "taken" | "scene">) {
  if (!r.label) return null;
  if (r.label === "unclear") return { text: "不明确", tone: "" };
  const risky = r.taken === riskyOf(r as DecisionRecord);
  if (r.label === "needed") return risky ? { text: "漏看", tone: "danger" } : { text: "需要 · 判对", tone: "ok" };
  return risky ? { text: "判对", tone: "ok" } : { text: "多看", tone: "warn" };
}

/** The judgement as a whole, from the answers that were adopted. */
export function groupOutcome(g: DecisionGroup) {
  const adopted = g.rows.filter((r) => r.adopted && !r.shadow);
  if (!adopted.length) return { text: "没定下", tone: "muted" };
  const counts = new Map<string, number>();
  for (const r of adopted) counts.set(r.taken || r.choice, (counts.get(r.taken || r.choice) ?? 0) + 1);
  if (counts.size === 1) {
    const [[c]] = [...counts];
    return { text: adopted.length > 1 ? `${adopted.length} 题都答${choiceName(c)}` : `答${choiceName(c)}`, tone: "" };
  }
  return { text: [...counts].map(([c, n]) => `${n} 题${choiceName(c)}`).join(" · "), tone: "" };
}

/** The worst label in a judgement, shown on its header: a miss first. */
export function groupLabel(g: DecisionGroup) {
  const all = g.rows.map(labelText).filter((x): x is NonNullable<typeof x> => !!x);
  return all.find((l) => l.tone === "danger") ?? all.find((l) => l.tone === "warn") ?? all[0] ?? null;
}

/** The stored material: an object of labelled sections, or older plain text. */
export function materialSections(m: unknown): { key: string; text: string }[] {
  if (m == null || m === "") return [];
  if (typeof m === "string") return [{ key: "材料", text: m }];
  if (typeof m === "object" && !Array.isArray(m))
    return Object.entries(m as Record<string, unknown>).map(([key, v]) => ({ key, text: typeof v === "string" ? v : JSON.stringify(v, null, 2) }));
  return [{ key: "材料", text: JSON.stringify(m, null, 2) }];
}
