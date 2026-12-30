import { activeAssignment } from "../identity/run-subjects.ts";
import type { ToolContext } from "./context.ts";
import type { OperationRule } from "../../core/config.ts";
import { userName } from "../../core/users.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { hostAccount } from "../identity/space-jobs.ts";

/** The machine's configured account belongs to its holder. A permission to request the
 * operation, or an approval by the requester, never lends that account. On replay the
 * executor verifies both parties and re-enters the tool with its original arguments. */
export async function hostConsent(ctx: ToolContext, name: string, args: Record<string, unknown>, purpose: string) {
  const holder = (await hostAccount(ctx.app)).userId;
  if (ctx.userId === holder) return null;
  if (ctx.approved && ctx.approvedBy === holder && ctx.accountGrant === name) return null;
  if (ctx.shadow || ctx.view || activeAssignment(ctx.runId)) throw new HttpError(403, "这次运行不能申请借用账号");
  const who = await userName(ctx.app, ctx.userId);
  const result = await held(ctx, name, args, `${who} 申请${purpose}。只批准这一次操作。\n\n${truncate(JSON.stringify(args, null, 1), 2000)}`, undefined, undefined, holder);
  if (result.isError) throw new HttpError(403, result.text);
  return result.text;
}

/** Preserve an explicit confirmation across a second, separate request to the account holder. */
export async function confirmAction(ctx: ToolContext, name: string, args: Record<string, unknown>, question: string) {
  if (ctx.actor === "user" || ctx.approved) return null;
  const result = await held(ctx, name, args, question);
  if (result.isError) throw new HttpError(403, result.text);
  return result.text;
}

/** Ordinary approvals keep the call's scope. A temporary delegation also requires a live assignment. */
export async function held(ctx: ToolContext, name: string, args: Record<string, unknown>, question?: string, extraContext?: Record<string, unknown>, rule?: OperationRule, identityOwner?: string): Promise<{ text: string; isError: boolean; pendingApproval?: boolean }> {
  const { createAsk, describeAnswer, waitForAnswer } = await import("../asks/asks.ts");
  const { app, tools: allowed, ...rest } = ctx;
  const requester = ctx.userId;
  const delegated = identityOwner !== undefined && identityOwner !== requester;
  const ownerId = rule ? ctx.operationGrant!.approver : identityOwner ?? requester;
  const grantId = activeAssignment(ctx.runId)?.grantId;
  const ask = await createAsk(app, {
    runId: ctx.runId, ...(delegated || grantId ? { conversationId: null } : {}),
    decision: delegated ? { action: "identity.use", ownerId } : { action: "tool.approve", ownerId, runId: ctx.runId, grantId },
    kind: "approval",
    question: question ?? `${ctx.spec ?? ctx.role ?? "助理"} 要调用 ${name}：\n${truncate(JSON.stringify(args, null, 1), 1500)}`,
    tool: name,
    args,
    context: { ...rest, tools: allowed ? [...allowed] : null, ...extraContext,
      ...(delegated && { identityOwner, askedBy: requester, toName: await userName(app, identityOwner) }) },
  });
  const got = await waitForAnswer(app, ask.id, (rule?.approval?.waitSeconds ?? app.config.approvals.waitSeconds) * 1000, requester);
  if (got.status === "pending")
    return { text: `${name} 需要${ask.toName ?? "本人"}批准（${ask.id}），还在等。可以先做别的，再 wait_answer(ask_id="${ask.id}") 看结果；批准后宿主会执行并把结果告诉你，不要自己重复调用。`, isError: false, pendingApproval: true };
  return { text: describeAnswer(got), isError: !got.approved || !!got.result?.startsWith("失败：") };
}
