import type { App } from "../../core/app.ts";
import type { AttentionKey, AttentionReplaySource } from "../../kernel/channels/attention-evidence.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { boundWatchAttention } from "../../loops/intake/watch-attention.ts";
import { attentionPrecheck, type AttentionPrecheck } from "../../loops/mentions/attention-claim.ts";
import { FOLLOW_WAIT_MS } from "../../loops/mentions/handling.ts";
import { addressed, ruleClaim, rulesJudging } from "../../loops/rules/store.ts";

function watchAttentionClaim(app: App, source: AttentionReplaySource, key: AttentionKey, nowMs: number) {
  if (!moduleEnabled("intake")) return;
  const reservation = source.reservation(key);
  if (!reservation) return;
  const bound = boundWatchAttention(app, key, reservation, nowMs);
  if (!bound) return;
  const receipt = source.receipt(key, bound.claim.runId, reservation.contextId, bound.conversationId);
  return receipt ? { ...bound.claim, receipt } : bound.claim;
}

/**
 * Explicit replay entry for a captured group batch, after storage and watch routing.
 * Not called from live capture, the bot or search-ahead: no writes, scheduling, model or sends.
 * The caller supplies the trusted capture identity (bot and CLI IDs differ). Bot / rule priority
 * remains external to watch evidence; this reports rather than consumes their existing claim.
 */
export function previewMentionClaims(app: App, source: AttentionReplaySource,
  opts: { nowMs?: number; waitStartedAtMs?: number } = {}) {
  const verdicts: { eventId: string; legacyWatchSuppresses: boolean; precheck: AttentionPrecheck | { action: "defer"; reason: "bot-addressed" | "rules-judging" | "rule-claim" } }[] = [];
  if (!moduleEnabled("mentions") || !app.config.mentions.enabled) return verdicts;
  const nowMs = opts.nowMs ?? Date.now();
  for (const { key, legacyWatchSuppresses, ruleKey, ruleScope } of source.events(nowMs)) {
    const { eventId } = key;
    const rule = ruleClaim(app, ruleKey, ruleScope, new Date(key.occurredAtMs).toISOString());
    const priority = rulesJudging(ruleKey) ? "rules-judging" : rule && !rule.failed ? "rule-claim" : addressed(app, ruleKey) ? "bot-addressed" : null;
    if (priority) {
      verdicts.push({ eventId, legacyWatchSuppresses, precheck: { action: "defer", reason: priority } });
      continue;
    }
    const proof = watchAttentionClaim(app, source, key, nowMs);
    verdicts.push({ eventId, legacyWatchSuppresses, precheck: attentionPrecheck(key, proof, { nowMs, waitMs: FOLLOW_WAIT_MS, startedAtMs: opts.waitStartedAtMs }) });
  }
  return verdicts;
}
