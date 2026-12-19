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

export type AttentionReceipt = Readonly<{ key: AttentionKey; runId: string; sentAtMs: number; messageId: string }>;

/** The host assembles this evidence from a trusted transport and the watch after proving access and
 * attachment to the actual run. A group registration or "handled" marker isn't evidence. */
export type AttentionClaim = Readonly<{
  key: AttentionKey;
  runId: string;
  acceptedAtMs: number;
  pending: boolean;
  notBeforeMs?: number;
  receipt?: AttentionReceipt;
}>;

/** A channel binds this read-only port to one already captured batch. No live registration. */
export type WatchReservation = Readonly<{ contextId: string; runId: string; acceptedAt: string; spaceId: string }>;
export type AttentionReplaySource = {
  events(nowMs: number): Iterable<{ key: AttentionKey; ruleKey: string; ruleScope: string; legacyWatchSuppresses: boolean }>;
  reservation(key: AttentionKey): WatchReservation | undefined;
  receipt(key: AttentionKey, runId: string, contextId: string, conversationId: string): AttentionReceipt | undefined;
};
