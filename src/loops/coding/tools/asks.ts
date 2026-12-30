import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { HttpError } from "../../../core/util.ts";
import { ASK_WAIT_MAX } from "../../../kernel/tools/display.ts";
import { withdrawalFor } from "../../../kernel/asks/handlers.ts";
import { ownTurn } from "../../../kernel/tools/turn.ts";
import { space } from "../../../kernel/tools/scope.ts";

export function registerAskControlTools() {
  def({
    name: "wait_answer",
    description: `接着等本人对 ask_user 提问（或待批准操作）的回答，每次最多 ${ASK_WAIT_MAX} 秒，没等到可以再调用。`,
    schema: z.object({ ask_id: z.string(), wait_seconds: z.number().int().min(1).max(ASK_WAIT_MAX).optional() }),
    handler: async (ctx, a) => {
      const { getAsk, describeAnswer, waitForAnswer } = await import("../../../kernel/asks/asks.ts");
      const ask = await getAsk(ctx.app, a.ask_id);
      if (ask.userId !== ctx.userId && ask.askedBy !== ctx.userId) throw new HttpError(403, "不是这次运行提的问题");
      const { codeQuestionWork, codeRoundForQuestion } = await import("../code-questions.ts");
      const work = await codeQuestionWork(ctx.app, ask.id);
      if (work) {
        const r = await codeRoundForQuestion(ctx.app, ctx.runId);
        if (!r || (r.input.continueFrom ?? r.id) !== work) throw new HttpError(403, "这个提问不属于这次编码交办");
      }
      const got = await waitForAnswer(ctx.app, ask.id, (a.wait_seconds ?? ASK_WAIT_MAX) * 1000, ctx.userId);
      return describeAnswer(got);
    },
  });

  def({
    name: "withdraw_ask",
    description:
      "撤回这次运行或这个会话里还没回答的问题。也可撤回这个会话发起或正在汇报的编码交办里的编码提问、转交给本人的提问和 Git 同步卡片。撤回后网页不再列出，飞书卡片不能再点，不会执行卡片选项。提出需求的人可在原会话撤回仍待确认的受理卡。其他宿主决定卡片和待批准的操作不能撤回。",
    write: true,
    schema: z.object({
      ask_id: z.string().describe("提问或 Git 同步卡片的 id"),
      reason: z.string().max(200).optional().describe("一句话说明为什么不再需要（会显示在失效的卡片上），默认“提问的 Agent 已撤回”"),
    }),
    handler: async (ctx, a) => {
      const { conversationOfRun, getAsk, lapseAsk } = await import("../../../kernel/asks/asks.ts");
      const ask = await getAsk(ctx.app, a.ask_id);
      const me = ctx.userId;
      // Its own question, or one asked earlier in the conversation this run works in, of this person or on their behalf.
      const conversation = await conversationOfRun(ctx.app, ctx.runId);
      const withdraw = withdrawalFor(ask.handler);
      if (withdraw && conversation && ctx.runId && await ownTurn(ctx)) return withdraw(ctx.app, ask, me, conversation, a.reason);
      const mine = ask.runId === ctx.runId || (!!conversation && ask.conversationId === conversation);
      const codeCard = ask.handler === "code-sync" || ask.handler === "code-question";
      const { codeRoundForQuestion, originalCodeQuestion } = await import("../code-questions.ts");
      const { codeAssistantIn } = await import("../tasks/code-chain.ts");
      const round = (!mine || codeCard) && ask.kind === "question" ? await codeRoundForQuestion(ctx.app, ask.runId) : null;
      const delegation = round && await codeAssistantIn(ctx.app, ctx.runId, me, round);
      if ((!mine && !delegation) || (ask.userId !== me && ask.askedBy !== me)) throw new HttpError(403, "只能撤回这次运行、会话或这个会话的编码交办里的提问");
      if (ask.kind !== "question" || (ask.handler && !(codeCard && delegation)))
        throw new HttpError(400, "只能撤回 Agent 的提问和这个会话的编码同步卡片，其他宿主卡片不能撤回");
      if (delegation && round?.spaceId) await space(ctx, round.spaceId);
      if (ask.status !== "pending") return `提问 ${ask.id} 已经${ask.status === "answered" ? "回答过了" : "失效了"}，不用撤回。`;
      const reason = a.reason?.trim() || "提问的 Agent 已撤回";
      const original = ask.handler === "code-question" ? await originalCodeQuestion(ctx.app, ask.id) : null;
      if (original) await lapseAsk(ctx.app, original, reason);
      await lapseAsk(ctx.app, ask.id, reason);
      return `已撤回提问 ${ask.id}。`;
    },
  });
}
