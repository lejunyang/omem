import { reactive } from "vue";
import { get } from "../../../api";

/**
 * Pair (docs/v2/loops/pairing.md): what the server leaves on an answer (`meta.pairing` of the message,
 * `output.pairing` of the turn) and on each Pair run's own `output.pairing`, in words. Five kinds sit
 * side by side in one object: 帮查 (`scoutRunId`, `notes`…), 交卷检查 (`checkRunId`, `checked`, `items`…),
 * 盯着 (`looks`, `nudges`, `watchRunIds`…), 双答 (`double`) and 改稿 (`rewrite`, only when the writing did not pass). `line` is the server's own sentence
 * (src/loops/chat/pair/pair-labels.ts `pairingLine`); older messages without it are put in words here the same way.
 */
export type PairState = "delivered" | "late" | "seen" | "dropped";
export type Deliver = "hold" | "followup";
export type CheckItem = { item: number; result: "yes" | "no" | "na"; gap: string; basis: string; severity: "must" | "minor" | null | ""; state: string };
export type PairMerge = { agreed: number; oneSided: number; conflicts: number; resolved: number; unresolved: number };
export type DoubleReason = "no-ai" | "capacity" | "quota" | "second-failed" | "timeout" | "merge-failed" | "cancelled";
export type PairDouble = { secondRunId: string | null; secondAI: { profile?: string; model?: string; effort?: string } | null; mergeRunId: string | null;
  result: "running" | "merged" | "first" | "cancelled"; reason: DoubleReason | null; waitMs: number | null; summary: PairMerge | null };
export type PairLook = { look_no: number; at: string; elapsed_ms: number; tool_calls: number; signals: string[]; verdict: "ok" | "nudge" | "ask-owner" | null;
  text: string; suggestion: string; basis: string; options: { label: string; effect: string }[]; state: "recorded" | "queued" | "delivered";
  delivered_at: string | null; ask_id: string | null; owner_choice: "continue" | "suggestion" | "stop" | null; skip_reason: string | null };
export type PairVersion = "revised" | "original";
export type PairMetaAll = {
  line?: string;
  scoutRunId?: string; notes?: number; beforeAnswer?: number; deliver?: Deliver; holdMs?: number;
  checkRunId?: string; checked?: boolean; gaps?: number; must?: number; checkChanged?: boolean; checkRevised?: boolean; checkDeliver?: Deliver; checkHoldMs?: number; items?: CheckItem[];
  looks?: number; nudges?: number; askedOwner?: boolean; watchRunIds?: string[]; lookSkipped?: number;
  double?: PairDouble;
  rewrite?: { checkId: string; show: "both" | "final"; result: "running" | PairVersion; why: string };
};
/** The 帮查 part alone, as the first period's pages and runs know it. */
export type PairMeta = { scoutRunId: string; notes: number; beforeAnswer: number; deliver: Deliver; holdMs: number };
export type PairSummary = PairMeta & { states?: Partial<Record<PairState, number>>; elapsedMs?: number };

// ---- names: the server's (`GET /api/pairing/display`), these until it answers ---------------------------------
/** Same words as src/loops/chat/pair/pair-labels.ts `PAIR_LABELS` (a test keeps the two equal). */
export const PAIR_LABEL_DEFAULTS = {
  name: "Pair", scout: "帮查", check: "检查", watch: "盯着", double: "双答", rewrite: "改稿",
  rewriteChoices: { revised: "新版更好", original: "原来的更好" } as Record<PairVersion, string>,
  followup: "先发后补", hold: "查完再发", checkHold: "先拦",
  settingsTitle: "Pair：帮查", checkSettingsTitle: "Pair：交卷检查", watchSettingsTitle: "Pair：盯着", doubleSettingsTitle: "Pair：双答",
  presets: { off: "关", frugal: "省", steady: "稳", custom: "自定义" } as Record<string, string>,
  watchVerdicts: { ok: "正常", nudge: "建议", "ask-owner": "请本人定" } as Record<string, string>,
  watchSkipped: { "no-ai": "没有合适 AI", capacity: "名额已满", quota: "额度不足" } as Record<string, string>,
  watchChoices: ["继续", "照建议改", "停下这一轮"] as string[],
};
export type PairLabels = typeof PAIR_LABEL_DEFAULTS;
export const pairDisplay = reactive<{ labels: PairLabels; command: string; loaded: boolean }>({ labels: { ...PAIR_LABEL_DEFAULTS }, command: "pair", loaded: false });
let displayLoad: Promise<void> | null = null;
/** Loads the names once per tab; an error or a refusal keeps the defaults. */
export function loadPairDisplay() {
  displayLoad ??= get<{ labels: Partial<PairLabels>; commands: { name: string } }>("/api/pairing/display").then((d) => {
    pairDisplay.labels = { ...PAIR_LABEL_DEFAULTS, ...d.labels };
    pairDisplay.command = d.commands?.name || "pair";
    pairDisplay.loaded = true;
  }).catch(() => undefined);
  return displayLoad;
}

// ---- 帮查 -------------------------------------------------------------------------------------------
export const PAIR_STATES: { key: PairState; label: string; hint: string }[] = [
  { key: "delivered", label: "及时送到", hint: "回答写完以前送到了干活的那一轮" },
  { key: "late", label: "晚到", hint: "回答写完以后才查到，交给补答看一遍" },
  { key: "seen", label: "干活的已看过", hint: "干活的自己已经打开或引用了，没再送" },
  { key: "dropped", label: "没送出", hint: "超过每轮上限，或停止、等待到点前没送到" },
];
export const DELIVER_LABEL: Record<Deliver, string> = { followup: "先发后补", hold: "查完再发" };

/** Seconds, read as seconds; a minute or more as minutes. */
export function secondsText(ms: number) {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
}

// ---- 交卷检查 -----------------------------------------------------------------------------------------
/** The five fixed items of src/loops/chat/roles/pair-checker.md, in order (`item` 1–5). */
export const CHECK_ITEMS = ["问的每一点都答到了", "关键结论有出处、原文支持", "数字、时间、范围的口径对得上", "提问要求的形式和限制照做了", "明显该查的方向查到了"];
export const CHECK_RESULT: Record<CheckItem["result"], string> = { yes: "是", no: "否", na: "不适用" };

// ---- 双答 ----------------------------------------------------------------------------------------------
export const DOUBLE_REASON: Record<DoubleReason, string> = {
  "no-ai": "没有另一家可用的模型", capacity: "名额已满", quota: "额度不足", "second-failed": "第二答失败",
  timeout: "到了总时限", "merge-failed": "合成失败", cancelled: "停止了",
};

// ---- the line under an answer ----------------------------------------------------------------------------
/**
 * The line the server writes (`pairingLine(p, true)` in src/loops/chat/pair/pair-labels.ts), word for word, for a
 * message saved before the server put it in `line`. test/loops/chat/pair/web-pairing.test.ts compares the two.
 */
export function composePairLine(p: PairMetaAll) {
  const name = pairDisplay.labels.name, lines: string[] = [];
  if (p.notes !== undefined) lines.push(`${name} 提醒了 ${p.notes} 条，回答前送到 ${p.beforeAnswer ?? 0} 条`);
  if (p.checked) lines.push(p.gaps ? `复核出 ${p.gaps} 处${p.checkChanged ? "，已补" : ""}` : "复核：通过");
  if (p.nudges || p.askedOwner) lines.push(`看了 ${p.looks ?? 0} 次进展，提醒 ${p.nudges ?? 0} 条${p.askedOwner ? "，问了本人" : ""}`);
  if (p.double) {
    const d = p.double, prefix = `${pairDisplay.labels.double}：`;
    if (d.result === "merged") {
      const n = d.summary;
      lines.push(prefix + (n === null ? "已合成，没有摘要" : n.conflicts + n.oneSided === 0 ? "两个回答一致" : `有 ${n.conflicts + n.oneSided} 处不一致，${n.resolved} 处已核对，${n.unresolved} 处请你定`));
    } else if (d.result === "first") {
      const reasons: Record<DoubleReason, string> = { "no-ai": "没有另一家可用的模型，这次只答了一遍", capacity: "名额已满，这次只答了一遍", quota: "额度不足，这次只答了一遍",
        "second-failed": "第二个回答没等到，这是第一个的回答", timeout: d.mergeRunId ? "合成没等到，这是第一个的回答；第二答可从运行页打开" : "第二个回答没等到，这是第一个的回答",
        "merge-failed": "合成失败，这是第一个的回答；第二答可从运行页打开", cancelled: "已停止" };
      lines.push(prefix + reasons[d.reason!]);
    }
  }
  return lines.join(" · ");
}

/** Which Pair kinds have something to say on this answer (a 帮查 that sent nothing and a 盯着 that only saw “正常” stay quiet). */
export function pairParts(p: PairMetaAll) {
  return {
    scout: !!p.scoutRunId && (p.notes ?? 0) > 0,
    check: !!p.checkRunId && !!p.checked,
    watch: !!(p.nudges || p.askedOwner),
    double: !!p.double && (p.double.result === "merged" || p.double.result === "first"),
    rewrite: !!p.rewrite,
  };
}
export const pairLineShown = (p: PairMetaAll) => Object.values(pairParts(p)).some(Boolean);

/** The quiet line: the server's words, and how long the answer was held back when it waited for Pair. */
export function pairLine(p: PairMetaAll) {
  const parts = [p.line || composePairLine(p)];
  const held = (p.deliver === "hold" && p.scoutRunId) || (p.checkDeliver === "hold" && p.checkRunId);
  const ms = Math.max(p.holdMs ?? 0, p.checkHoldMs ?? 0);
  if (held && ms >= 1000) parts.push(`回答多等了 ${secondsText(ms)}`);
  return parts.filter(Boolean).join(" · ");
}

/** Where the line leads: the one Pair run when only one kind spoke, otherwise the answer's own run, which lists them all. */
export function pairLink(p: PairMetaAll, turnRunId?: string | null) {
  const parts = pairParts(p);
  const runs = [
    parts.scout ? p.scoutRunId : null,
    parts.check ? p.checkRunId : null,
    parts.watch ? p.watchRunIds?.at(-1) ?? null : null,
    parts.double ? p.double!.mergeRunId ?? p.double!.secondRunId : null,
  ];
  const spoke = Object.values(parts).filter(Boolean).length;
  if (spoke > 1 && turnRunId) return turnRunId;
  return runs.find(Boolean) ?? turnRunId ?? null;
}

/** Which icon fits the line: the kind that spoke, or the plain Pair mark when several did. */
export function pairIcon(p: PairMetaAll) {
  const parts = pairParts(p);
  const spoke = Object.entries(parts).filter(([, v]) => v).map(([k]) => k);
  if (spoke.length !== 1) return "sparkles";
  return ({ scout: "search", check: "check", watch: "eye", double: "layers", rewrite: "edit" } as Record<string, string>)[spoke[0]];
}

export const isPairMeta = (v: unknown): v is PairMetaAll => {
  if (!v || typeof v !== "object") return false;
  const p = v as PairMetaAll;
  return typeof p.line === "string" || typeof p.scoutRunId === "string" || typeof p.checkRunId === "string" || Array.isArray(p.watchRunIds) || (!!p.double && typeof p.double === "object");
};

/** Every Pair run an answer's `meta.pairing` names (its line changes when one of them ends). */
export function pairRuns(v: unknown): string[] {
  if (!isPairMeta(v)) return [];
  return [v.scoutRunId, v.checkRunId, ...(v.watchRunIds ?? []), v.double?.secondRunId, v.double?.mergeRunId].filter((x): x is string => !!x);
}

// ---- the settings (`pairing`, src/core/config.ts) ----------------------------------------------------------------
export type PairKind = "scout" | "check" | "watch" | "double" | "rewrite";
export type PairPreset = "off" | "frugal" | "steady" | "custom";
/** The kinds' settings, as loose records: the page knows the fields it shows. */
export type PairingSettings = { preset: PairPreset } & Record<PairKind, { enabled: boolean } & Record<string, unknown>>;
/**
 * What `PUT /api/settings` gets for one change: always the whole `pairing` with that change applied and
 * the preset said outright (src/kernel/identity/settings-sections.ts merges part by part, and drops a preset that
 * is only echoed while switches change). A new preset goes with the switches as they act now; a switch
 * is only changed under `custom`; a field keeps the preset and the switches as they are.
 */
export function pairingChange(cur: PairingSettings, op: { preset: PairPreset } | { kind: PairKind; enabled: boolean } | { kind: PairKind; change: Record<string, unknown> }): { pairing: PairingSettings } {
  if ("preset" in op) return { pairing: { ...cur, preset: op.preset } };
  if ("enabled" in op) return { pairing: { ...cur, preset: "custom", [op.kind]: { ...cur[op.kind], enabled: op.enabled } } };
  const { enabled: _ignored, ...change } = op.change;
  return { pairing: { ...cur, [op.kind]: { ...cur[op.kind], ...change } } };
}
