import { activeAssignment, runUser } from "../identity/run-subjects.ts";
import type { ToolContext } from "./context.ts";
import type { OperationRule } from "../../core/config.ts";
import { userName } from "../../core/users.ts";
import { truncate } from "../../core/util.ts";

/** Ordinary approvals keep the call's scope. A temporary delegation also requires a live assignment. */
export async function held(ctx: ToolContext, name: string, args: Record<string, unknown>, question?: string, extraContext?: Record<string, unknown>, rule?: OperationRule, larkApprover?: string): Promise<{ text: string; isError: boolean }> {
  const { createAsk, describeAnswer, waitForAnswer } = await import("../asks/asks.ts");
  const { app, tools: allowed, ...rest } = ctx;
  const requester = ctx.userId ?? runUser(app, ctx.runId);
  const delegated = larkApprover !== undefined && larkApprover !== requester;
  const ownerId = rule ? ctx.operationGrant!.approver : larkApprover ?? requester;
  const grantId = activeAssignment(ctx.runId)?.grantId;
  const ask = createAsk(app, {
    runId: ctx.runId, ...(delegated || grantId ? { conversationId: null } : {}),
    decision: delegated ? { action: "identity.use", ownerId } : { action: "tool.approve", ownerId, runId: ctx.runId, grantId },
    kind: "approval",
    question: question ?? `${ctx.spec ?? ctx.role ?? "助理"} 要调用 ${name}：\n${truncate(JSON.stringify(args, null, 1), 1500)}`,
    tool: name,
    args,
    context: { ...rest, tools: allowed ? [...allowed] : null, ...extraContext,
      ...(delegated && { larkApprover, askedBy: requester, toName: userName(app, larkApprover) }) },
  });
  const got = await waitForAnswer(app, ask.id, (rule?.approval?.waitSeconds ?? app.config.approvals.waitSeconds) * 1000, requester);
  if (got.status === "pending")
    return { text: `${name} 需要${ask.toName ?? "本人"}批准（${ask.id}），还在等。可以先做别的，再 wait_answer(ask_id="${ask.id}") 看结果；批准后宿主会执行并把结果告诉你，不要自己重复调用。`, isError: false };
  return { text: describeAnswer(got), isError: !got.approved || !!got.result?.startsWith("失败：") };
}
