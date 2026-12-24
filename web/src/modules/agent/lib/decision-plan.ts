/**
 * 判断方案（`/api/ai/decision/plans`，src/kernel/asks/plans/）在页面上的读法：每道题从哪来，
 * 草稿和服务端补丁（add / disable / enable / edit / combine / context / locked）之间的换算，回放结果的一句话，
 * 历史上每一版比它前一版改了什么。服务端给生效的方案、生效的各层、停用的题（`disabled`）和最近 20 版（`history`）。
 */
/**
 * 有主问题的方案由它定结论：多选一（`choice`，`options` 是每种结论的说明）或是非题（`yes` / `no` 是两种结论的说明）。
 * 加的题都是是非题，`pick` 写答“是”时按哪种结论处理。
 */
/** `aside`：附带问的单选题，答案只给后面的模型当提示，不影响结论；选项由宿主按每一批列。 */
export type PlanQuestion = { id: string; instructions: string; weight?: number; type: string; options?: Record<string, string>; yes?: string; no?: string; pick?: string; aside?: boolean };
export type PlanPatch = {
  add?: { id: string; instructions: string; weight?: number; pick?: string }[];
  disable?: string[];
  enable?: string[];
  edit?: { id: string; instructions?: string; weight?: number; pick?: string; options?: Record<string, string> }[];
  combine?: { mode?: CombineMode; threshold?: number };
  context?: Record<string, number>;
  locked?: string[];
};
export type CombineMode = "any" | "all" | "score";
/** 有主问题的合法：主问题先按门槛选定，加的题答是就按它写的结论处理，几道题冲突时取 `order` 里靠后的；门槛和顺序由场景定，这里改不了。 */
export type PlanCombine = { mode: CombineMode; threshold: number } | { mode: "choice"; threshold: number; order: string[] };
export type PlanLayer = {
  id: string; scope: "global" | "space" | "chat" | "member"; scope_id: string; patch: PlanPatch;
  by: "agent" | "user" | "proposal"; by_user: string; reason: string; created_at: string; replaces: string | null;
};
/** `context` 里的 null 是整块都给、不截（要不要起巡检的那几项）。 */
export type Plan = {
  task: string; scene?: { name: string; questionId: string }; questions: PlanQuestion[]; context: Record<string, number | null>; contextLimit?: number;
  combine: PlanCombine;
};
/** 停用的题：`disabledIn` 是停用它的那一层，`canEnable` 说这个人能不能恢复（成员只能恢复自己停用的）。 */
export type DisabledQuestion = {
  id: string; instructions: string; weight?: number; pick?: string;
  source: "builtin" | PlanLayer["scope"]; disabledIn: PlanLayer["scope"]; canEnable: boolean;
};
/** 一版：替换和撤回都留着，新的在前。 */
export type PlanVersion = Omit<PlanLayer, "replaces"> & {
  state: "active" | "replaced" | "reverted"; replaced_at?: string | null; reverted_at?: string | null; reverted_by?: string;
};
export type PlanView = { plan: Plan; layers: PlanLayer[]; locked: string[]; disabled?: DisabledQuestion[]; history?: PlanVersion[] };
export type Transition = { from: string; to: string; count: number };
/** 是非题方案回放给多 / 少；多选一方案给每种“从哪种处理变成哪种”的批数（`transitions`）。 */
export type Replay =
  | { recomputed: number; unavailable: number; more: number; less: number; missed: number; missedGroups: string[]; transitions?: undefined }
  | { recomputed: number; unavailable: number; transitions: Transition[]; needed: number; missed: number; more?: undefined; less?: undefined; missedGroups?: undefined };
export type Scope = "global" | "chat" | "mine" | "space";

/**
 * 每一种判断在页面上的说法。名字、说明和结论的叫法和服务端登记的一致（扩展点 `decisionPlan` 的 label、about、outcomes，
 * 接口 `/api/ai/decision/plans/tasks`；test/web/decision-plan-tasks.test.ts 对着查），其余是页面自己的词。
 * `context` 是各自背景的键，按给模型的顺序。
 */
export type PlanTask = {
  value: string; label: string; about: string;
  /** 几种结论的叫法，从不管到要管。没写的（文档移到团队空间）加的题作用固定，见 about。 */
  outcomes?: Record<string, string>;
  /** 判断为“是”之后做的事，用在“任一题为是就细读”。 */
  act: string; unit: string;
  /** 回放里“答是的多了 / 少了”怎么说：“多细读”“少巡检”。 */
  more: string; less: string;
  context: Record<string, string>;
  /** 背景合计会再截到 `contextLimit`（默认 3000 字）；巡检的各块直接进材料，不再截。 */
  capped: boolean;
  chatNote: string;
  /** 加题时输入框里的例子。 */
  example: string;
  /** 能给某个群单独加题。 */
  perChat?: boolean;
  /** 只有本人的全局一层：成员看不到（`notify-known`）。 */
  globalOnly?: boolean;
  /** 不按群分，按空间分：空间管理者给自己空间加题。加的题只会把东西留下，没有合起来算和回放。 */
  spaces?: boolean;
};
const plain = { act: "处理", more: "", less: "", context: {}, capped: false, chatNote: "" };
export const PLAN_TASKS: PlanTask[] = [
  {
    ...plain, value: "step-ask", label: "下一步要不要来问你", unit: "次",
    about: "助手跟着一件事想出了下一步（要你定、要你做，或者它想替你改点什么），发卡问你之前先判断值不值得。答「只记着」的写在事项页的时间线里，不发卡、不提醒。",
    outcomes: { record: "只记着，不问你", ask: "发卡问你" }, example: "是不是在问要不要改本人的汇报文档？",
  },
  {
    ...plain, value: "item", label: "要不要替你建事项", unit: "件",
    about: "助手在后台整理消息、开会、巡检时，觉得有件事该替你记下来。你亲口让它建的不走这里。答「不建」的不会出现在事项里，也不会有后续提醒。",
    outcomes: { skip: "不建", candidate: "助手先自己跟着", keep: "直接建" }, example: "是不是值班工单里别人主值班的问题？",
  },
  {
    ...plain, value: "follow", label: "事项有新动静要不要跟进", unit: "批",
    about: "盯着的群或文档有新内容时，要不要让助手读一遍、更新这件事。答「不跟进」的这一批就跳过，也不会有后面的提问。",
    outcomes: { no: "不跟进", yes: "跟进" }, example: "新内容是不是只有机器人的构建通知？",
  },
  {
    ...plain, value: "meeting-outcomes", label: "会议结果要不要记到事项上", unit: "场",
    about: "一场会开完，助手整理出会上的决定、待办和没定的问题，判断要不要记到某件事项的时间线上。有把握属于这件事就直接记，没把握就留在会议纪要里，都不来问你。",
    outcomes: { skip: "不记，留在纪要里", record: "记到事项上" }, example: "是不是每周例会上顺带同步的进度？",
  },
  {
    ...plain, value: "notify-known", label: "后台通知要不要推给你", unit: "条", globalOnly: true,
    about: "巡检、整理这些后台任务想推一条飞书通知给你时，先看你自己最近在群里和对话里说过的话：能确认你已经知道这个结论、也不用再做什么，就不推，只留在网页的通知里。",
    outcomes: { yes: "不推，只留在网页", no: "推给你" }, example: "是不是在说某个别人负责的需求有了进展？",
  },
  {
    ...plain, value: "triage", label: "有人找你时怎么处理", unit: "批", perChat: true,
    about: "群里或私聊里有人找你时，先定这批消息是不用管、给你一句提醒，还是让助手查清再告诉你。",
    outcomes: { ignore: "不用管", notify: "简短提醒", handle: "先查再告诉你" },
    chatNote: "这个群的改动只管这个群里找你的消息。", example: "对方是不是在等本人今天给答复？",
  },
  {
    value: "ingest-precheck", label: "群里的新消息要不要细读", act: "细读", unit: "批", more: "多细读", less: "少细读", perChat: true,
    about: "群消息攒成一批后，先答几道题，再定要不要让模型从头细读、记事实和待办。都答不是的那批只存着，照样能搜到。",
    outcomes: { no: "不细读，只存着", yes: "细读" },
    context: { chat: "群画像", people: "发言人和本人是谁", items: "能读的未结事项", findings: "最近的整理结果", pace: "会话档位和理由" },
    capped: true, chatNote: "这个群的改动只在这批消息全来自它时生效。", example: "新行里有没有人在等本人评审或确认？",
  },
  {
    ...plain, value: "ingest-kind", label: "要细读的这批主要说什么", unit: "批", perChat: true,
    about: "上一步说这批有值得看的，再判一次主要说什么、是不是在说你某件没结的事项。只是闲聊或已知的不细读，其余把判断交给细读的模型先核对。判不出来就照常细读。",
    outcomes: { chat: "只是闲聊或已知的", unsure: "说不准是哪一类", fact: "新的事实", decision: "决定或进展", todo: "要办的事", correction: "更正旧结论" },
    context: { chat: "群画像", people: "发言人和本人是谁", items: "能读的未结事项", findings: "最近的整理结果" },
    capped: true, chatNote: "这个群的改动只在这批消息全来自它时生效。", example: "新行是不是只在约吃饭、聊周末安排？",
  },
  {
    value: "heartbeat-precheck", label: "要不要起一次巡检", act: "巡检", unit: "次", more: "多巡检", less: "少巡检", perChat: true,
    about: "每隔一阵助手会巡检一次新材料，看有没有该提醒你的。起之前先看一眼：答「不用看」就不起这一次，省下一轮模型，也不会有提醒。",
    outcomes: { no: "不巡检", yes: "巡检一次" },
    context: { items: "关注和等待中的事项", preview: "每份新材料的正文", sent: "已发给本人的通知", extra: "本人现状等附加信息" },
    capped: false, chatNote: "这个群的改动只在这次巡检的新材料全来自它时生效。", example: "新材料里有没有人催本人交周报？",
  },
  {
    ...plain, value: "doc-homing", label: "文档要不要移到团队空间", act: "移过去", unit: "篇", spaces: true,
    about: "成员写的飞书文档属于团队业务时，先看它是不是个人内容、写完了没有。写完的才移到团队空间；加的题答是，这篇就留在个人空间。",
    example: "这篇里有没有还没对外公布的报价？",
  },
];
export const planTask = (task: unknown) => PLAN_TASKS.find((t) => t.value === task) ?? PLAN_TASKS[0];
export const isPlanTask = (task: unknown): task is string => PLAN_TASKS.some((t) => t.value === task);
/** 成员能改的任务：只有本人一层的不算。 */
export const memberTask = (task: unknown): task is string => PLAN_TASKS.some((t) => t.value === task && !t.globalOnly);
export const choiceLabel = (task: string, id: string) => planTask(task).outcomes?.[id] ?? id;
export const UNDO_MS = 7 * 86400_000;
export const MAX_QUESTIONS = 8;
/** 分诊的主问题沿用整份角色说明，最多 2000 字；别的题 400 字（src/kernel/asks/plans/layers.ts）。 */
export const MAIN_MAX = 2000;
export const QUESTION_MAX = 400;
/** 一道题定结论的方案里的那一道。 */
export const mainOf = (plan: Plan) => (plan.combine.mode === "choice" ? plan.scene?.questionId ?? null : null);
/** 主问题每种结论的说明：多选一写在 `options`，是非题写在 `yes` / `no`。 */
const optionsOf = (q: PlanQuestion, main: boolean) => q.options ?? (main ? { yes: q.yes ?? "", no: q.no ?? "" } : undefined);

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
export const SCOPE_WORD: Record<PlanLayer["scope"], string> = { global: "全局", space: "这个空间", chat: "这个群", member: "你自己" };

/**
 * 一道题从哪来：最上面一层里加它的那一层；都没加就是内置的。成员只拿到自己那一层，
 * 别处来的题分不出内置还是全局加的，统称“共用”。
 */
export function originOf(id: string, layers: PlanLayer[], owner = true): { text: string; scope: PlanLayer["scope"] | null } {
  for (const l of [...layers].reverse()) {
    if (l.patch.add?.some((q) => q.id === id)) return { text: l.scope === "global" ? (owner ? "你设的全局" : "全局加的") : l.scope === "chat" ? "这个群加的" : l.scope === "space" ? "这个空间加的" : "你自己加的", scope: l.scope };
  }
  return { text: owner ? "内置" : "共用", scope: null };
}
export const editedIn = (id: string, layers: PlanLayer[]) => layers.filter((l) => l.patch.edit?.some((e) => e.id === id)).map((l) => l.scope);
export const DISABLED_IN: Record<PlanLayer["scope"], string> = { global: "全局停用的", space: "这个空间停用的", chat: "这个群停用的", member: "你自己停用的" };

// ---------------------------------------------------------------- the draft
/** `options` 只有主问题有；`pick` 只有加的题有。 */
export type DraftQuestion = {
  id: string; instructions: string; weight: string; added: boolean; off: boolean;
  options?: Record<string, string>; pick?: string; aside?: boolean;
};
export type Draft = {
  questions: DraftQuestion[];
  mode: CombineMode | "choice";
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
  const main = mainOf(view.plan);
  return {
    questions: view.plan.questions.map((q) => ({
      id: q.id, instructions: q.instructions, weight: q.weight == null ? "" : String(q.weight), added: false, off: false,
      ...(optionsOf(q, q.id === main) ? { options: { ...optionsOf(q, q.id === main) } } : {}), ...(q.pick ? { pick: q.pick } : {}), ...(q.aside ? { aside: true } : {}),
    })),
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
  const main = mainOf(view.plan);
  const choice = view.plan.combine.mode === "choice";
  for (const q of d.questions) {
    const text = q.instructions.trim();
    const w = choice ? undefined : num(q.weight);
    if (!q.off && !text) return { patch, error: `题「${q.id || "新题"}」的问法不能空着` };
    // 没改问法就不查长度；改了的和新加的最多 400 字，分诊的主问题 2000 字（和服务端一致）。
    const changed = q.added || text !== before.get(q.id)?.instructions.trim();
    const max = q.id === main ? MAIN_MAX : QUESTION_MAX;
    if (!q.off && changed && text.length > max) return { patch, error: `题「${q.id}」的问法最多 ${max} 字` };
    if (w !== undefined && !Number.isFinite(w)) return { patch, error: `题「${q.id}」的权重要是数字` };
    if (choice && q.id !== main && !q.off && !q.pick && !q.aside) return { patch, error: `「${text.slice(0, 20)}」要选答是时怎么处理` };
    const pick = q.id !== main && q.pick ? { pick: q.pick } : {};
    if (q.added) {
      if (q.off) continue;
      if (!q.id.trim()) return { patch, error: "新题要有 id" };
      (patch.add ??= []).push({ id: q.id.trim(), instructions: text, ...(w !== undefined ? { weight: w } : {}), ...pick });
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
    if (pick.pick && pick.pick !== old.pick) edit.pick = pick.pick;
    const was = optionsOf(old, q.id === main);
    if (q.options && was) {
      const options: Record<string, string> = {};
      for (const [k, v] of Object.entries(q.options)) {
        if (!v.trim() && old.options) return { patch, error: `「${choiceLabel(view.plan.task, k)}」的说明不能空着` };
        if (v.trim() && v.trim() !== was[k]?.trim()) options[k] = v.trim();
      }
      if (Object.keys(options).length) edit.options = options;
    }
    if (Object.keys(edit).length > 1) (patch.edit ??= []).push(edit);
  }
  if (d.enable.length) patch.enable = [...d.enable];
  if (scope !== "mine") {
    // 多选一方案的门槛和顺序由场景定，服务端不收 combine。
    if (scope !== "space" && !choice && d.mode !== "choice") {
      const t = Number(d.threshold);
      if (!Number.isFinite(t) || d.threshold.trim() === "") return { patch, error: "门槛要是数字" };
      const combine: PlanPatch["combine"] = {};
      if (d.mode !== view.plan.combine.mode) combine.mode = d.mode;
      if (t !== view.plan.combine.threshold) combine.threshold = t;
      if (Object.keys(combine).length) patch.combine = combine;
    }
    const context: Record<string, number> = {};
    for (const [k, raw] of Object.entries(scope === "space" ? {} : d.context)) {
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
  const { label, more, less, unit } = planTask(task);
  if (!r.recomputed && !r.unavailable) return `最近 ${days} 天没有「${label}」的判断记录可以重算。`;
  const gap = r.unavailable ? `；${r.unavailable} ${unit}缺答案没法重算` : "";
  if (r.transitions) {
    const moved = r.transitions.reduce((s, t) => s + t.count, 0);
    return `最近 ${days} 天重算了 ${r.recomputed} ${unit}：${moved ? `${moved} ${unit}的结论会变` : "结论都不变"}${r.needed ? `；事后看该提醒的 ${r.needed} ${unit}里，这样改还有 ${r.missed} ${unit}不提醒` : ""}${gap}。`;
  }
  const head = `最近 ${days} 天重算了 ${r.recomputed} ${unit}：会${more} ${r.more} ${unit}，${less} ${r.less} ${unit}`;
  const missed = r.less ? `，其中 ${r.missed} ${unit}抽查时发现过漏看` : "";
  return `${head}${missed}${gap}。`;
}
/** 有主问题的回放的一行：“不用管 → 简短提醒：3 批”，按批数从多到少。 */
export function transitionRows(r: Replay, task: string) {
  const { unit } = planTask(task);
  return [...(r.transitions ?? [])].sort((a, b) => b.count - a.count)
    .map((t) => ({ key: `${t.from}>${t.to}`, text: `${choiceLabel(task, t.from)} → ${choiceLabel(task, t.to)}：${t.count} ${unit}` }));
}

// ---------------------------------------------------------------- history
/** 题的名字：主问题（id 就是任务名）叫“主问题”，这一版里有问法的写问法开头，别的写 id。 */
const namesOf = (list: string[], task: string, texts: Map<string, string>) => list.map((id) => {
  const text = texts.get(id)?.replace(/\s+/g, " ").trim() ?? "";
  return id === task ? "主问题" : `「${text ? (text.length > 24 ? text.slice(0, 24) + "…" : text) : id}」`;
}).join("");
const byWeight = (task: string) => task === "ingest-precheck" || task === "heartbeat-precheck";
const fresh = (now: string[] = [], before: string[] = []) => now.filter((id) => !before.includes(id));

/**
 * 一版比它前一版改了什么，说成一行。每一版存的是这一层累积的补丁，所以和前一版比；
 * 没有前一版（这一层第一次改，或更早的不在最近 20 版里）时，整份补丁都算这一版改的。
 */
export function versionChange(task: string, p: PlanPatch, before: PlanPatch = {}) {
  const parts: string[] = [];
  const texts = new Map([...(before.add ?? []), ...(p.add ?? [])].map((q) => [q.id, q.instructions]));
  const ids = (list: string[]) => namesOf(list, task, texts);
  const addedBefore = new Map((before.add ?? []).map((q) => [q.id, q]));
  const added = (p.add ?? []).filter((q) => !addedBefore.has(q.id)).map((q) => q.id);
  if (added.length) parts.push(`加了${ids(added)}`);
  const reworded = (p.add ?? []).filter((q) => {
    const old = addedBefore.get(q.id);
    return old && (old.instructions !== q.instructions || old.weight !== q.weight);
  }).map((q) => q.id);
  const editBefore = new Map((before.edit ?? []).map((e) => [e.id, e]));
  const options: string[] = [];
  const picks: string[] = [];
  for (const e of p.edit ?? []) {
    const old = editBefore.get(e.id);
    if (!old || old.instructions !== e.instructions || old.weight !== e.weight) {
      if (e.instructions !== undefined || e.weight !== undefined) reworded.push(e.id);
    }
    if (e.options && Object.entries(e.options).some(([k, v]) => old?.options?.[k] !== v)) options.push(e.id);
    if (e.pick && e.pick !== old?.pick) picks.push(`${ids([e.id])}答是就${choiceLabel(task, e.pick)}`);
  }
  for (const q of p.add ?? []) {
    const old = addedBefore.get(q.id);
    if (old && q.pick && old.pick !== q.pick) picks.push(`${ids([q.id])}答是就${choiceLabel(task, q.pick)}`);
  }
  if (reworded.length) parts.push(`改了${ids(reworded)}的${byWeight(task) ? "问法或权重" : "问法"}`);
  if (options.length) parts.push(`改了${ids(options)}的选项说明`);
  if (picks.length) parts.push(picks.join("、"));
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
