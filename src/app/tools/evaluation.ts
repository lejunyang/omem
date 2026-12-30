import { z } from "zod";
import { nominate, nomination } from "../../loops/improve/evals/knowledge/leads.ts";
import { ownTurn } from "../../kernel/tools/turn.ts";
import { moduleDef } from "../../kernel/tools/registry.ts";
import { runSubjects } from "../../kernel/identity/run-subjects.ts";
import { isToolOwner } from "../../kernel/identity/tools.ts";
import { actingMember } from "../../loops/rules/acting.ts";
import { runUser, getRun } from "../../kernel/agent/run/runs.ts";
import { HttpError } from "../../core/util.ts";
import { space, runThread } from "../../kernel/tools/scope.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";

// The evaluation set's tool goes with the improve module (src/loops/improve/module.ts).
const def = moduleDef("improve");

export function registerCollectEvalCaseTool() {
  def({
    name: "collect_eval_case", readsOwnerData: true,
    description: "本轮遇到纠正、换来源或值得复用的查法，只传 nomination 留待核实的问题和缺口。收已结束的题需本人确认，并传 run、reference 和 rubric。",
    write: true,
    schema: z.object({
      nomination: nomination.optional().describe("本轮线索。question 写问题，gap 写哪里值得核实，不写答案。"),
      run: z.string().trim().min(1).max(80).optional().describe("原问答的运行 id"),
      scope: z.enum(["session", "turn"]).default("session"),
      from: z.string().trim().max(80).optional().describe("session 时从这一轮的运行 id 开始收（含）；不填按复盘的范围或这件事的几轮"),
      to: z.string().trim().max(80).optional().describe("session 时收到这一轮的运行 id 为止（含）"),
      reference: z.string().trim().min(1).max(30000).optional().describe("参考答案"),
      rubric: z.array(z.string().trim().min(1).max(1000)).min(1).max(20).optional().describe("评分要点，一条一个可核对的要求"),
      tags: z.array(z.string().trim().min(1).max(30)).max(12).optional(),
    }),
    handler: async (ctx, a) => {
      const subjects = ctx.runId && await runSubjects(ctx.app, ctx.runId);
      if (!ctx.runId || !subjects || subjects.beneficiaryId !== ctx.userId || subjects.identityId !== ctx.userId ||
          actingMember(ctx) || (isToolOwner(ctx.userId) && ctx.commandHomeUser === null) || await runUser(ctx.app, ctx.runId) !== ctx.userId)
        throw new HttpError(403, "只能在自己的运行里收进个人评测集");
      if (a.nomination) {
        if (a.run || a.reference || a.rubric || a.tags || a.from || a.to || !await ownTurn(ctx))
          throw new HttpError(400, "提名仅用于本轮自己的问题，不指定其他运行或评分标准");
        return nominate(ctx.app, ctx.userId, ctx.runId, a.nomination);
      }
      if (!a.run || !a.reference || !a.rubric) throw new HttpError(400, "确认收题需要原运行、参考答案和评分要点");
      const id = a.run.replace(/^run:/, "");
      const original = await getRun(ctx.app, id);
      if (original.spaceId) await space(ctx, original.spaceId);
      let bounds: { from?: string; to?: string } = {};
      if (a.scope === "session" && original.kind === "ask" && typeof original.input.conversationId === "string") {
        const { conversationReviewSegment } = await import("../../loops/chat/conversation-review.ts");
        const current = await runThread(ctx);
        const review = current ? (await findThread(ctx.app, current))?.settings.conversationReview : undefined;
        if (review?.conversationId === original.input.conversationId && review.runIds.includes(id))
          bounds = { from: review.runIds[0], to: review.runIds.at(-1) };
        if (a.from || a.to) bounds = { ...(a.from && { from: a.from.replace(/^run:/, "") }), ...(a.to && { to: a.to.replace(/^run:/, "") }) };
        if (isToolOwner(ctx.userId)) {
          const turns = await conversationReviewSegment(ctx.app, original.input.conversationId, { runId: id, ...bounds });
          for (const t of turns) await space(ctx, t.spaceId);
        }
      }
      const { collectCase } = await import("../../loops/improve/evals/cases.ts");
      const options = { by: "assistant" as const, userId: ctx.userId, spaces: ctx.spaces, reference: a.reference, rubric: a.rubric, tags: a.tags, scope: a.scope, ...bounds };
      const c = await collectCase(ctx.app, id, options);
      return `已收进评测集：${c.id}${c.missing.length ? `（有材料缺失：${c.missing.join("；")}）` : ""}。`;
    },
  });
}
