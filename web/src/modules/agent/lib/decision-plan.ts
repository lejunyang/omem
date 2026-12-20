/**
 * 判断方案（`/api/ai/decision/plans`，src/kernel/asks/plans/）在页面上的读法：每道题从哪来，
 * 草稿和服务端补丁（add / disable / enable / edit / combine / context / locked）之间的换算，回放结果的一句话，
 * 历史上每一版比它前一版改了什么。服务端给生效的方案、生效的各层、停用的题（`disabled`）和最近 20 版（`history`）。
 */
export type PlanQuestion = { id: string; instructions: string; weight?: number; type: string };
export type PlanPatch = {
  add?: { id: string; instructions: string; weight?: number }[];
  disable?: string[];
  enable?: string[];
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
/** `context` 里的 null 是整块都给、不截（巡检预查沿用原预筛的几项）。 */
export type Plan = {
  task: string; questions: PlanQuestion[]; context: Record<string, number | null>; contextLimit?: number;
  combine: { mode: CombineMode; threshold: number };
};
/** 停用的题：`disabledIn` 是停用它的那一层，`canEnable` 说这个人能不能恢复（成员只能恢复自己停用的）。 */
export type DisabledQuestion = {
  id: string; instructions: string; weight?: number;
  source: "builtin" | PlanLayer["scope"]; disabledIn: PlanLayer["scope"]; canEnable: boolean;
};
/** 一版：替换和撤回都留着，新的在前。 */
export type PlanVersion = Omit<PlanLayer, "replaces"> & {
  state: "active" | "replaced" | "reverted"; replaced_at?: string | null; reverted_at?: string | null; reverted_by?: string;
};
export type PlanView = { plan: Plan; layers: PlanLayer[]; locked: string[]; disabled?: DisabledQuestion[]; history?: PlanVersion[] };
export type Replay = { recomputed: number; unavailable: number; more: number; less: number; missed: number; missedGroups: string[] };
export type Scope = "global" | "chat" | "mine";

/**
 * 有判断方案的任务。没有接口列出它们（服务端的扩展点 `decisionPlan` 带 `label`，但不对外），所以写死这两项，
 * 和 src/context/sources/ingest-plan.ts、src/loops/supervise/heartbeat-plan.ts 对齐；`context` 是各自背景的键，按给模型的顺序。
 */
export type PlanTask = {
  value: string; label: string; line: string;
  /** 判断为“是”之后做的事，用在“任一题为是就精读”“会多巡检 3 次”。 */
  act: string; unit: string;
  context: Record<string, string>;
  /** 背景合计会再截到 `contextLimit`（默认 3000 字）；巡检预查的各块直接进材料，不再截。 */
  capped: boolean;
  chatNote: string;
  /** 加题时输入框里的例子。 */
  example: string;
};
export const PLAN_TASKS: PlanTask[] = [
  {
    value: "ingest-precheck", label: "精读轻判", line: "新消息攒成一批后要不要让模型精读", act: "精读", unit: "批",
    context: { chat: "群画像", people: "发言人和本人是谁", items: "能读的未结事项", findings: "最近的整理结果", pace: "会话档位和理由" },
    capped: true, chatNote: "这个群的改动只在这批消息全来自它时生效。", example: "新行里有没有人在等本人评审或确认？",
  },
  {
    value: "heartbeat-precheck", label: "巡检预查", line: "上次巡检以来的新材料要不要起一次巡检", act: "巡检", unit: "次",
    context: { items: "关注和等待中的事项", preview: "每份新材料的正文", sent: "已发给本人的通知", extra: "本人现状等附加信息" },
    capped: false, chatNote: "这个群的改动只在这次巡检的新材料全来自它时生效。", example: "新材料里有没有人催本人交周报？",
  },
];
export const planTask = (task: unknown) => PLAN_TASKS.find((t) => t.value === task) ?? PLAN_TASKS[0];
export const isPlanTask = (task: unknown): task is string => PLAN_TASKS.some((t) => t.value === task);
export const UNDO_MS = 7 * 86400_000;
export const MAX_QUESTIONS = 8;

export function combineOptions(task: string): { value: CombineMode; label: string; title: string }[] {
  const { act, unit } = planTask(task);
  return [
    { value: "any", label: `任一题为是就${act}`, title: `有一题答“是”，或哪一题拿不准，这${unit}就${act}` },
    { value: "all", label: `每题都是才${act}`, title: `每一题都有把握地答“是”才${act}` },
    { value: "score", label: "按权重计分", title: `各题答“是”的把握乘权重加起来，到门槛就${act}` },
  ];
}
export const contextLabel = (task: string, key: string) => planTask(task).context[key] ?? key;
export const BY_LABEL: Record<PlanLayer["by"], string> = { agent: "对话", proposal: "提议", user: "页面" };

const layerOf = (scope: Scope): PlanLayer["scope"] => (scope === "mine" ? "member" : scope);
export const SCOPE_WORD: Record<PlanLayer["scope"], string> = { global: "全局", chat: "这个群", member: "你自己" };

/**
 * 一道题从哪来：最上面一层里加它的那一层；都没加就是内置的。成员只拿到自己那一层，
 * 别处来的题分不出内置还是全局加的，统称“共用”。
 */
export function originOf(id: string, layers: PlanLayer[], owner = true): { text: string; scope: PlanLayer["scope"] | null } {
  for (const l of [...layers].reverse()) {
    if (l.patch.add?.some((q) => q.id === id)) return { text: l.scope === "global" ? (owner ? "你设的全局" : "全局加的") : l.scope === "chat" ? "这个群加的" : "你自己加的", scope: l.scope };
  }
  return { text: owner ? "内置" : "共用", scope: null };
}
export const editedIn = (id: string, layers: PlanLayer[]) => layers.filter((l) => l.patch.edit?.some((e) => e.id === id)).map((l) => l.scope);
export const DISABLED_IN: Record<PlanLayer["scope"], string> = { global: "全局停用的", chat: "这个群停用的", member: "你自己停用的" };

// ---------------------------------------------------------------- the draft
export type DraftQuestion = { id: string; instructions: string; weight: string; added: boolean; off: boolean };
export type Draft = {
  questions: DraftQuestion[];
  mode: CombineMode;
  threshold: string;
  /** 生效值是 null（不限）的块不在这里：补丁只收数字，改了就回不到不限，页面上只读。 */
  context: Record<string, string>;
  /** 这一层自己锁的题；下面几层锁的另算（`inheritedLocks`），这里改不了。 */
  locked: string[];
  /** 停用的题里要恢复的（保存后生效）。 */
  enable: string[];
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
    context: Object.fromEntries(Object.entries(view.plan.context).flatMap(([k, v]) => (v === null ? [] : [[k, String(v)]]))),
    locked: [...(ownLayer(view, scope)?.patch.locked ?? [])],
    enable: [],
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
    // 内置的题可以比 200 字长（巡检预查那道是原预筛的整段说明）：没改问法就不查，改了才要压到 200 字以内。
    const changed = q.added || text !== before.get(q.id)?.instructions.trim();
    if (!q.off && changed && text.length > 200) return { patch, error: `题「${q.id}」的问法最多 200 字` };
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
    if (text !== old.instructions.trim()) edit.instructions = text;
    if (w !== undefined && w !== old.weight) edit.weight = w;
    if (Object.keys(edit).length > 1) (patch.edit ??= []).push(edit);
  }
  if (d.enable.length) patch.enable = [...d.enable];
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
      if (raw.trim() === "" || !Number.isInteger(n) || n < 0) return { patch, error: `「${contextLabel(view.plan.task, k)}」要填 0 或正整数` };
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
export function replayText(r: Replay, task: string, days = 7) {
  const { label, act, unit } = planTask(task);
  if (!r.recomputed && !r.unavailable) return `最近 ${days} 天没有能重算的${label}记录。`;
  const head = `最近 ${days} 天重算了 ${r.recomputed} ${unit}：会多${act} ${r.more} ${unit}，少${act} ${r.less} ${unit}`;
  const missed = r.less ? `，其中 ${r.missed} ${unit}抽查时发现过漏看` : "";
  const gap = r.unavailable ? `；${r.unavailable} ${unit}缺答案没法重算` : "";
  return `${head}${missed}${gap}。`;
}

// ---------------------------------------------------------------- history
const ids = (list: string[]) => list.map((id) => `「${id}」`).join("");
const fresh = (now: string[] = [], before: string[] = []) => now.filter((id) => !before.includes(id));

/**
 * 一版比它前一版改了什么，说成一行。每一版存的是这一层累积的补丁，所以和前一版比；
 * 没有前一版（这一层第一次改，或更早的不在最近 20 版里）时，整份补丁都算这一版改的。
 */
export function versionChange(task: string, p: PlanPatch, before: PlanPatch = {}) {
  const parts: string[] = [];
  const addedBefore = new Map((before.add ?? []).map((q) => [q.id, q]));
  const added = (p.add ?? []).filter((q) => !addedBefore.has(q.id)).map((q) => q.id);
  if (added.length) parts.push(`加了${ids(added)}`);
  const reworded = (p.add ?? []).filter((q) => {
    const old = addedBefore.get(q.id);
    return old && (old.instructions !== q.instructions || old.weight !== q.weight);
  }).map((q) => q.id);
  const editBefore = new Map((before.edit ?? []).map((e) => [e.id, e]));
  for (const e of p.edit ?? []) {
    const old = editBefore.get(e.id);
    if (!old || old.instructions !== e.instructions || old.weight !== e.weight) reworded.push(e.id);
  }
  if (reworded.length) parts.push(`改了${ids(reworded)}的问法或权重`);
  const off = fresh(p.disable, before.disable);
  if (off.length) parts.push(`停用${ids(off)}`);
  const back = [...fresh(before.disable, p.disable), ...fresh(p.enable, before.enable)].filter((id) => !off.includes(id));
  if (back.length) parts.push(`恢复${ids([...new Set(back)])}`);
  const mode = p.combine?.mode;
  if (mode && mode !== before.combine?.mode) parts.push(`合起来改成“${combineOptions(task).find((c) => c.value === mode)?.label ?? mode}”`);
  const threshold = p.combine?.threshold;
  if (threshold != null && threshold !== before.combine?.threshold) parts.push(`门槛改成 ${threshold}`);
  const context = Object.entries(p.context ?? {}).filter(([k, v]) => before.context?.[k] !== v);
  if (context.length) parts.push(`${context.map(([k, v]) => `${contextLabel(task, k)}改成 ${v} 字`).join("、")}`);
  const locked = fresh(p.locked, before.locked);
  if (locked.length) parts.push(`锁住${ids(locked)}`);
  const unlocked = fresh(before.locked, p.locked);
  if (unlocked.length) parts.push(`解锁${ids(unlocked)}`);
  return parts.join("；") || "和前一版一样";
}

/** 历史里每一版的前一版：同一层里比它早、没被撤回的那一版（撤回的版本不会再被接着改）。 */
export function previousVersion(history: PlanVersion[], i: number) {
  const v = history[i];
  return history.slice(i + 1).find((o) => o.scope === v.scope && o.scope_id === v.scope_id && o.state !== "reverted");
}
