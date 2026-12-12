import type { ToolContext } from "./context.ts";
import type { OperationRule } from "../../core/config.ts";
import { OWNER, userName } from "../../core/users.ts";
import { truncate } from "../../core/util.ts";

/**
 * A tool listed in `approvals.tools`: the call waits for the owner's OK. Approved, it runs with
 * the context it was made in (also after this run has ended); refused, the reason goes back.
 */
export async function held(ctx: ToolContext, name: string, args: Record<string, unknown>, question?: string, extraContext?: Record<string, unknown>, rule?: OperationRule, larkApprover?: string): Promise<{ text: string; isError: boolean }> {
  const { createAsk, describeAnswer, waitForAnswer } = await import("../../agents/asks.ts");
  const { app, tools: allowed, ...rest } = ctx;
  const requester = ctx.userId ?? OWNER;
  const delegated = larkApprover !== undefined && larkApprover !== requester;
  const ask = createAsk(app, {
    runId: ctx.runId,
    ...(delegated && { conversationId: null }),
    userId: rule ? ctx.operationGrant!.approver : larkApprover ?? requester,
    kind: "approval",
    question: question ?? `${ctx.spec ?? ctx.role ?? "助理"} 要调用 ${name}：\n${truncate(JSON.stringify(args, null, 1), 1500)}`,
    tool: name,
    args,
    context: { ...rest, tools: allowed ? [...allowed] : null, ...extraContext,
      ...(delegated && { larkApprover, askedBy: requester, toName: userName(app, larkApprover) }) },
  });
  const got = await waitForAnswer(app, ask.id, (rule?.approval?.waitSeconds ?? app.config.approvals.waitSeconds) * 1000, ctx.userId ?? OWNER);
  if (got.status === "pending")
    return { text: `${name} 需要${ask.toName ?? "本人"}批准（${ask.id}），还在等。可以先做别的，再 wait_answer(ask_id="${ask.id}") 看结果；批准后宿主会执行并把结果告诉你，不要自己重复调用。`, isError: false };
  return { text: describeAnswer(got), isError: !got.approved || !!got.result?.startsWith("失败：") };
}
