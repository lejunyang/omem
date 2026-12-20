import type { App } from "../../core/app.ts";
import { activeUser, findUser } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { runReadScope, runUser } from "../../kernel/identity/run-subjects.ts";
import { hostAccount, requireHostAccount, requireHostRun } from "../../kernel/identity/space-jobs.ts";
import { messageClaims, singleReply } from "../../kernel/runs/handling.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import type { Rule, RuleEvent } from "./types.ts";

export const replyEntry = (rule: Rule) => rule.origin && "kind" in rule.origin && rule.origin.kind === "situation" ? "situation" : "rule";

/** 事件键可以按群去重，回复始终按触发消息认领。 */
export function ruleReply(app: App, rule: Rule, e: RuleEvent) {
  if (e.kind !== "message" || !e.message || !singleReply(app)) return null;
  return messageClaims(app, { channel: "lark", messageId: e.message.id, entry: replyEntry(rule), userId: ruleAccount(app, rule).userId });
}

/** Installation rules start under the account that owns the inbox, regardless of the
 * message sender or an action's list of potential act_as targets. A message wake
 * also has its creator on file. It cannot borrow the installation's inbox. */
export function ruleAccount(app: App, rule: Pick<Rule, "temporary" | "spaceId">, waiting?: Run) {
  if (waiting) {
    const { runSpace } = requireHostRun(app, waiting.id);
    // Older waits only have an effective run space. A global rule could use the
    // space of the message or document, so only compare a known binding.
    const changed = "ruleSpaceId" in waiting.input
      ? waiting.input.ruleSpaceId !== (rule.spaceId ?? null)
      : rule.spaceId && runSpace && rule.spaceId !== runSpace;
    if (changed) throw new HttpError(403, "规则的空间已变化，不能接着执行原来的动作");
  }
  const by = rule.temporary?.setBy;
  return by ? requireHostAccount(app, by.userId ?? runUser(app, by.runId)) : hostAccount(app);
}

/** A lane may also contain a hand-off to a member, or work from an earlier space. */
export function canJoinRuleRun(app: App, job: Run, userId: string, spaceId: string | null) {
  return job.spaceId === spaceId && runUser(app, job.id) === userId
    && (!spaceId || runReadScope(app, job.id, [spaceId]).length !== 0);
}

/** Shared probes may be called by a member's watch. Their command approvals
 * belong to that run, even though the installation supplied the probe code. */
export function scriptUser(app: App, runId: string, spaceId: string) {
  const userId = runUser(app, runId);
  if (!activeUser(findUser(app, userId)) || !runReadScope(app, runId, [spaceId]).length)
    throw new HttpError(403, "运行的账号或空间已不可用");
  return userId;
}
