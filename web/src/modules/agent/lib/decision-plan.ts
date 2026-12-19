/**
 * 判断方案（`/api/ai/decision/plans`，src/kernel/asks/plans/）在页面上的读法：每道题从哪来、哪一层停用了它，
 * 草稿和服务端补丁（add / disable / edit / combine / context / locked）之间的换算，回放结果的一句话。
 * 服务端只给生效的方案和生效的各层；被停用的内置题只剩 id。
 */
export type PlanQuestion = { id: string; instructions: string; weight?: number; type: string };
export type PlanPatch = {
  add?: { id: string; instructions: string; weight?: number }[];
  disable?: string[];
  edit?: { id: string; instructions?: string; weight?: number }[];
  combine?: { mode?: CombineMode; threshold?: number };
  context?: Record<string, number>;
  locked?: string[];
};
export type CombineMode = "any" | "all" | "score";
export type PlanLayer = {
  id: string; scope: "global" | "chat" | "member"; scope_id: string; patch: PlanPatch;
  by: "agent" | "user" | "proposal"; by_user: string; reason: string; created_at: string; replaces: string | null;
};
export type Plan = {
  task: string; questions: PlanQuestion[]; context: Record<string, number>; contextLimit?: number;
  combine: { mode: CombineMode; threshold: number };
};
export type PlanView = { plan: Plan; layers: PlanLayer[]; locked: string[] };
export type Replay = { recomputed: number; unavailable: number; more: number; less: number; missed: number; missedGroups: string[] };
export type Scope = "global" | "chat" | "mine";

export const PLAN_TASK = "ingest-precheck";
export const UNDO_MS = 7 * 86400_000;
export const MAX_QUESTIONS = 8;

export const COMBINE: { value: CombineMode; label: string; title: string }[] = [
  { value: "any", label: "任一题为是就读", title: "有一题答“是”，或哪一题拿不准，这批就精读" },
  { value: "all", label: "每题都是才读", title: "每一题都有把握地答“是”才精读" },
  { value: "score", label: "按权重计分", title: "各题答“是”的把握乘权重加起来，到门槛就精读" },
];
/** 背景各块（src/context/sources/ingest-plan.ts 的 context），按给模型的顺序。 */
export const CONTEXT_LABEL: Record<string, string> = {
  chat: "群画像", people: "发言人和本人是谁", items: "能读的未结事项", findings: "最近的整理结果", pace: "会话档位和理由",
};
export const contextLabel = (key: string) => CONTEXT_LABEL[key] ?? key;
export const BY_LABEL: Record<PlanLayer["by"], string> = { agent: "对话", proposal: "提议", user: "页面" };

const layerOf = (scope: Scope): PlanLayer["scope"] => (scope === "mine" ? "member" : scope);
export const SCOPE_WORD: Record<PlanLayer["scope"], string> = { global: "全局", chat: "这个群", member: "你自己" };

/** 一道题从哪来：最上面一层里加它的那一层；都没加就是内置的。 */
export function originOf(id: string, layers: PlanLayer[], owner = true): { text: string; scope: PlanLayer["scope"] | null } {
  for (const l of [...layers].reverse()) {
    if (l.patch.add?.some((q) => q.id === id)) return { text: l.scope === "global" ? (owner ? "你设的全局" : "全局加的") : l.scope === "chat" ? "这个群加的" : "你自己加的", scope: l.scope };
  }
  return { text: "内置", scope: null };
}
export const editedIn = (id: string, layers: PlanLayer[]) => layers.filter((l) => l.patch.edit?.some((e) => e.id === id)).map((l) => l.scope);
/** 被哪一层停用的题（只剩 id），按层的先后。 */
export function disabledByLayers(layers: PlanLayer[], shown: Set<string>) {
  const out: { id: string; scope: PlanLayer["scope"] }[] = [];
  for (const l of layers) for (const id of l.patch.disable ?? []) if (!shown.has(id) && !out.some((d) => d.id === id)) out.push({ id, scope: l.scope });
  return out;
}

// ---------------------------------------------------------------- the draft
export type DraftQuestion = { id: string; instructions: string; weight: string; added: boolean; off: boolean };
export type Draft = {
  questions: DraftQuestion[];
  mode: CombineMode;
  threshold: string;
  context: Record<string, string>;
  /** 这一层自己锁的题；下面几层锁的另算（`inheritedLocks`），这里改不了。 */
  locked: string[];
  reason: string;
};

export function ownLayer(view: PlanView, scope: Scope) {
  return view.layers.find((l) => l.scope === layerOf(scope));
}
export function draftFrom(view: PlanView, scope: Scope): Draft {
  return {
    questions: view.plan.questions.map((q) => ({ id: q.id, instructions: q.instructions, weight: q.weight == null ? "" : String(q.weight), added: false, off: false })),
    mode: view.plan.combine.mode,
    threshold: String(view.plan.combine.threshold),
    context: Object.fromEntries(Object.entries(view.plan.context).map(([k, v]) => [k, String(v)])),
    locked: [...(ownLayer(view, scope)?.patch.locked ?? [])],
    reason: "",
  };
}
const num = (s: string) => (s.trim() === "" ? undefined : Number(s));

/** 草稿和生效方案的差，写成服务端的补丁；有不合法的值时返回第一处问题。 */
export function patchFrom(view: PlanView, scope: Scope, d: Draft): { patch: PlanPatch; error?: string } {
  const patch: PlanPatch = {};
  const before = new Map(view.plan.questions.map((q) => [q.id, q]));
  for (const q of d.questions) {
    const text = q.instructions.trim();
    const w = num(q.weight);
    if (!q.off && !text) return { patch, error: `题「${q.id || "新题"}」的问法不能空着` };
    if (text.length > 200) return { patch, error: `题「${q.id}」的问法最多 200 字` };
    if (w !== undefined && !Number.isFinite(w)) return { patch, error: `题「${q.id}」的权重要是数字` };
    if (q.added) {
      if (q.off) continue;
      if (!q.id.trim()) return { patch, error: "新题要有 id" };
      (patch.add ??= []).push({ id: q.id.trim(), instructions: text, ...(w !== undefined ? { weight: w } : {}) });
      continue;
    }
    if (q.off) {
      (patch.disable ??= []).push(q.id);
      continue;
    }
    const old = before.get(q.id)!;
    const edit: NonNullable<PlanPatch["edit"]>[number] = { id: q.id };
    if (text !== old.instructions) edit.instructions = text;
    if (w !== undefined && w !== old.weight) edit.weight = w;
    if (Object.keys(edit).length > 1) (patch.edit ??= []).push(edit);
  }
  if (scope !== "mine") {
    const t = Number(d.threshold);
    if (!Number.isFinite(t) || d.threshold.trim() === "") return { patch, error: "门槛要是数字" };
    const combine: PlanPatch["combine"] = {};
    if (d.mode !== view.plan.combine.mode) combine.mode = d.mode;
    if (t !== view.plan.combine.threshold) combine.threshold = t;
    if (Object.keys(combine).length) patch.combine = combine;
    const context: Record<string, number> = {};
    for (const [k, raw] of Object.entries(d.context)) {
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isInteger(n) || n < 0) return { patch, error: `「${contextLabel(k)}」要填 0 或正整数` };
      if (n !== view.plan.context[k]) context[k] = n;
    }
    if (Object.keys(context).length) patch.context = context;
    const own = ownLayer(view, scope)?.patch.locked ?? [];
    const locked = d.locked.filter((id) => d.questions.some((q) => q.id === id && !q.off));
    if (JSON.stringify([...locked].sort()) !== JSON.stringify([...own].sort())) patch.locked = locked;
  }
  return { patch };
}
export const emptyPatch = (p: PlanPatch) => !Object.keys(p).length;

/** 回放结果的一句话。 */
export function replayText(r: Replay, days = 7) {
  if (!r.recomputed && !r.unavailable) return `最近 ${days} 天没有能重算的轻判记录。`;
  const head = `最近 ${days} 天重算了 ${r.recomputed} 批：会多读 ${r.more} 批，少读 ${r.less} 批`;
  const missed = r.less ? `，其中 ${r.missed} 批抽查时发现过漏看` : "";
  const gap = r.unavailable ? `；${r.unavailable} 批缺答案没法重算` : "";
  return `${head}${missed}${gap}。`;
}

/** 这一层的累积改动，说成一行。 */
export function patchSummary(p: PlanPatch) {
  const parts: string[] = [];
  if (p.add?.length) parts.push(`加了 ${p.add.map((q) => q.id).join("、")}`);
  if (p.disable?.length) parts.push(`停用 ${p.disable.join("、")}`);
  if (p.edit?.length) parts.push(`改了 ${p.edit.map((q) => q.id).join("、")}`);
  if (p.combine?.mode) parts.push(`合起来：${COMBINE.find((c) => c.value === p.combine!.mode)?.label}`);
  if (p.combine?.threshold != null) parts.push(`门槛 ${p.combine.threshold}`);
  if (p.context && Object.keys(p.context).length) parts.push(`背景 ${Object.entries(p.context).map(([k, v]) => `${contextLabel(k)} ${v} 字`).join("、")}`);
  if (p.locked?.length) parts.push(`锁住 ${p.locked.join("、")}`);
  return parts.join("；") || "没有改动";
}
