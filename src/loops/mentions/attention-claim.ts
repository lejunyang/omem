/** A side effect has its own identity: a group reply, mere observation, or another person's
 * reminder must not substitute for getting this specific event in front of this beneficiary. */
export type AttentionKey = Readonly<{
  channel: string;
  eventId: string;
  chatId: string;
  topicId: string | null;
  occurredAtMs: number;
  beneficiaryId: string;
  effect: "private-attention";
}>;

type Receipt = Readonly<{ key: AttentionKey; runId: string; sentAtMs: number; messageId: string }>;

/** Only a trusted, read-only adapter can supply this evidence, after proving current access and
 * attachment to the actual run. A group registration or "handled" marker isn't evidence. */
export type AttentionClaim = Readonly<{
  key: AttentionKey;
  runId: string;
  acceptedAtMs: number;
  pending: boolean;
  notBeforeMs?: number;
  receipt?: Receipt;
}>;

export type AttentionPrecheck =
  | { action: "continue"; reason: "unproven" | "finished-without-receipt" | "wait-expired" }
  | { action: "wait"; untilMs: number }
  | { action: "yield"; receiptId: string };

const same = (a: AttentionKey, b: AttentionKey) =>
  a.channel === b.channel && a.eventId === b.eventId && a.chatId === b.chatId &&
  a.topicId === b.topicId && a.occurredAtMs === b.occurredAtMs &&
  a.beneficiaryId === b.beneficiaryId && a.effect === b.effect;

/** No timer, claim write, or external action. Retrying never extends the original deadline. */
export function attentionPrecheck(key: AttentionKey, proof: AttentionClaim | undefined, clock: {
  nowMs: number; waitMs: number; startedAtMs?: number;
}): AttentionPrecheck {
  const { nowMs, waitMs, startedAtMs } = clock;
  if (!proof?.runId || !same(key, proof.key) || !Number.isFinite(key.occurredAtMs) || !Number.isFinite(proof.acceptedAtMs) ||
      proof.acceptedAtMs < key.occurredAtMs || !(proof.acceptedAtMs <= nowMs)) return { action: "continue", reason: "unproven" };
  const { receipt } = proof;
  if (receipt?.messageId && receipt.runId === proof.runId && same(key, receipt.key) &&
      receipt.sentAtMs >= proof.acceptedAtMs && receipt.sentAtMs <= nowMs)
    return { action: "yield", receiptId: receipt.messageId };
  if (!proof.pending) return { action: "continue", reason: "finished-without-receipt" };
  const untilMs = Math.min(proof.acceptedAtMs, startedAtMs ?? nowMs) + waitMs;
  if (Number.isFinite(untilMs) && nowMs < untilMs && (proof.notBeforeMs === undefined || proof.notBeforeMs < untilMs))
    return { action: "wait", untilMs };
  return { action: "continue", reason: "wait-expired" };
}
