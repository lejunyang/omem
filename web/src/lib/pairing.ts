/**
 * Pair · 帮查 (docs/v2/pairing.md): what the server leaves on an answer (`meta.pairing` of the message,
 * `output.pairing` of the turn) and on the scout's own run (`output.pairing` with `states`), in words.
 */
export type PairMeta = { scoutRunId: string; notes: number; beforeAnswer: number; deliver: "hold" | "followup"; holdMs: number };
export type PairState = "delivered" | "late" | "seen" | "dropped";
export type PairSummary = PairMeta & { states?: Partial<Record<PairState, number>>; elapsedMs?: number };

export const PAIR_STATES: { key: PairState; label: string; hint: string }[] = [
  { key: "delivered", label: "及时送到", hint: "回答写完以前送到了干活的那一轮" },
  { key: "late", label: "晚到", hint: "回答写完以后才查到，交给补答看一遍" },
  { key: "seen", label: "干活的已看过", hint: "干活的自己已经打开或引用了，没再送" },
  { key: "dropped", label: "没送出", hint: "超过每轮上限，或停止、等待到点前没送到" },
];
export const DELIVER_LABEL: Record<PairMeta["deliver"], string> = { followup: "先发后补", hold: "查完再发" };

/** Seconds, read as seconds; a minute or more as minutes. */
export function secondsText(ms: number) {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
}

/** The quiet line under an answer: how many the partner sent, how many arrived before it was written. */
export function pairLine(p: PairMeta) {
  const parts = [`Pair 提醒了 ${p.notes} 条，回答前送到 ${p.beforeAnswer} 条`];
  if (p.deliver === "hold" && p.holdMs >= 1000) parts.push(`回答多等了 ${secondsText(p.holdMs)}`);
  return parts.join(" · ");
}

export const isPairMeta = (v: unknown): v is PairMeta =>
  !!v && typeof v === "object" && typeof (v as PairMeta).scoutRunId === "string" && typeof (v as PairMeta).notes === "number";
