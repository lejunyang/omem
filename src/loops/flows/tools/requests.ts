import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { canOfferRequest } from "../requests/policy.ts";
import { offerPreview, previewInput, previewRequest, readyToOffer } from "../requests/preview.ts";

export function registerProposeRequestTool() {
  const def = moduleDef("flows");
  def({
    name: "preview_request",
    available: (app, userId, turn) => canOfferRequest(app, userId, turn?.runId, true),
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
