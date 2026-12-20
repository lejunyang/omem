import type { App } from "../../../core/app.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";
import { noteVerdict, replyBatch } from "../../../kernel/runs/handling.ts";
import type { FirstLookInput, LookMessage, OutcomeKind } from "./first-look.ts";

export function lookEntry(input: FirstLookInput, source: FirstLookInput["source"]) {
  return { actor: source === "listen" ? "watch" : source,
    by: input.rule?.id ?? input.listen?.contextId ?? input.situation?.contextId } as const;
}

export function noteLookVerdict(app: App, r: Run, input: FirstLookInput, messages: LookMessage[], verdict: OutcomeKind | null) {
  const events = messages.map(m => m.id);
  if (!events.length && input.situation) events.push(String(input.situation.event.key ?? `situation:${input.situation.instanceId}`));
  for (const event of events) noteVerdict(app, { ...lookEntry(input, input.source), event, stage: "first-look", verdict, runId: r.id });
}

// 规则交给持续跟进时仍由规则认领。入口自己的快看和深查沿用同一个答复者。
export function lookClaims(app: App, input: FirstLookInput, messages: LookMessage[]) {
  const via = input.situation?.event.ruleReply as string | undefined;
  const entry = via ? "rule" : lookEntry(input, input.source).actor;
  const ruleId = via ?? input.rule?.id ?? (input.situation && `situation:${input.situation.contextId}`);
  return replyBatch(app, input.userId, entry, messages, ruleId);
}
