import { seqEvery } from "../../core/seq.ts";
import { dbTurn } from "../../core/db.ts";
import type { App } from "../../core/app.ts";
import { notifyRecurring } from "../../kernel/asks/notify.ts";
import { getRun, runUser, setRunOutput } from "../../kernel/agent/run/runs.ts";
import { channelOf } from "../../kernel/channels/registry.ts";
import { ruleRunClaims } from "../../kernel/runs/handling.ts";
import { HttpError } from "../../core/util.ts";

/** One rule's failures, however it failed (the agent's own report, its script): repeats fold into one notification. */
export const ruleFailureCause = (ruleId: string) => `rule-failed:${ruleId}`;

/** The agent reports failure; delivery follows the owner's rule, including backend failures. */
const pending = new WeakMap<App, Map<string, Promise<string>>>();
export function reportRuleFailure(app: App, runId: string, summary: string): Promise<string> {
  let calls = pending.get(app);
  if (!calls) pending.set(app, calls = new Map());
  const prior = calls.get(runId);
  if (prior) return prior;
  const call = dbTurn(() => deliverFailure(app, runId, summary)).finally(() => calls!.delete(runId));
  calls.set(runId, call);
  return call;
}

async function deliverFailure(app: App, runId: string, summary: string) {
  const run = await getRun(app, runId);
  const rule = run.input.rule as { id: string; name: string; failureTo?: "owner" | "chat"; failureChatId?: string; failureBot?: string } | undefined;
  if (run.kind !== "agent" || !rule) throw new HttpError(400, "这不是规则任务");
  if (run.output.ruleFailure) return "这次运行的失败已经通知，不重复发送。";
  const claims = await ruleRunClaims(app, run);
  if (claims.length && await seqEvery(claims, c => c.reclaim())) return "这条消息已有别的入口处理";
  for (const claim of claims) await claim.finish();
  let to = rule.failureTo ?? "owner";
  const body = `规则「${rule.name}」执行失败：\n${summary}`;
  if (to === "chat" && rule.failureChatId) {
    const channel = !rule.failureBot || rule.failureBot === "main" ? "lark" : `lark:${rule.failureBot}`;
    const instance = channelOf(app, channel);
    try {
      if (instance) await instance.send({ channel, chatId: rule.failureChatId, kind: "group" }, body, { runId, purpose: "answer" });
      else to = "owner";
    }
    catch { to = "owner"; }
  } else to = "owner";
  // A rule that keeps failing (every alarm it handles, say) is one card that counts, not one message per run.
  if (to === "owner") await notifyRecurring(app, ruleFailureCause(rule.id), { userId: await runUser(app, runId), title: `规则「${rule.name}」执行失败`, body: summary, link: `#/runs/${runId}` });
  await setRunOutput(app, runId, { ruleFailure: { to, summary, at: new Date().toISOString() } });
  return `失败已${to === "owner" ? "通知本人" : "发到规则指定群聊"}，最终回答不会再发送到群里。`;
}
