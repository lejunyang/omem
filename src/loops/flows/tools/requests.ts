import { z } from "zod";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { origin } from "../../../context/items/tracking/request-turn.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { reviewerQuery, reviewers } from "../requests/reviewers.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { canOfferRequest } from "../requests/policy.ts";
import { offerPreview, previewInput, previewRequest, readyToOffer } from "../requests/preview.ts";

export function registerProposeRequestTool() {
  const def = moduleDef("flows");
  def({
    name: "read_acceptance", write: false, readsOwnerData: true, schema: reviewerQuery,
    available: (app, user, turn) => canOfferRequest(app, user, turn?.runId, "read"),
    description: "查团队需求本次独立验收的指派、版本和轮值。填事项 item，多处验收再填 stage。需要推荐人选才用 history 查同话题以往决定。duty 可指定团队专题、修订、记录和职责字段。只读，不指派、不催办。",
    handler: async (ctx, q) => {
      const turn = await origin(ctx.app, ctx.runId);
      if (!turn || !turn.spaceId || ctx.view || ctx.shadow || ctx.boardAccess || ctx.incomingWork ||
          ctx.role === "guest" || ctx.role === "front-desk" || ctx.tools && !ctx.tools.has("read_item"))
        throw new HttpError(403, "本轮不能查看团队验收");
      const personal = !turn.group && (await findSpace(ctx.app, turn.spaceId))?.kind === "personal";
      const spaces = ctx.sourceSpaces?.filter(id => !ctx.spaces || ctx.spaces.includes(id)) ?? ctx.spaces;
      return JSON.stringify(await reviewers({ app: ctx.app, readers: readersFor(ctx), spaces, tools: ctx.tools,
        turn: { space: personal ? undefined : turn.spaceId, group: turn.group, conversation: turn.conversationId } }, q));
    },
  });
  def({
    name: "preview_request",
    available: (app, userId, turn) => canOfferRequest(app, userId, turn?.runId, "preview"),
    description: "本轮明确要求把一项需求排进开发交付时，先带原话试算。查重并列分级、验收缺口和拟执行动作。不会发卡、建事项或单据。普通问答、一次性报表、直接交给编码助手的事照常办。",
    write: false, readsOwnerData: true, schema: previewInput, handler: previewRequest,
  });
  def({
    name: "propose_request",
    available: async (app, user, turn, phase) => await canOfferRequest(app, user, turn?.runId) &&
      (phase === "prepare" || await readyToOffer(app, user, turn?.runId)),
    description: "为本轮明确交付的需求发送预览里的受理卡。只发一次，点头后才建事项和开始流程。",
    write: true,
    schema: z.strictObject({ preview: z.string().min(1).max(80).describe("本轮 preview_request 返回的一次性预览编号") }),
    handler: (ctx, a) => offerPreview(ctx, a.preview),
  });
}
