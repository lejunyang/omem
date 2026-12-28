import { moduleDef, type Tool } from "../../../kernel/tools/registry.ts";
const def = moduleDef("situations");
import {
  saveSituationArgs, saveFromChat, startSituationArgs, startFromChat, escalateSituationArgs, escalateFromTurn,
  updateSituationArgs, updateFromTurn, proposeSituationArgs, proposeFromSettle,
} from "../tools.ts";
import { writeSpace, space } from "../../../kernel/tools/scope.ts";
import { ownTurn, runLarkChat, taskInput } from "../../../kernel/tools/turn.ts";
import { readSituationReviewArgs, readSituationReview, markSituationArgs, markSituation } from "../marks.ts";
import { situationOfRun } from "../chat.ts";
import { HttpError } from "../../../core/util.ts";

const assigned: NonNullable<Tool["available"]> = async (app, userId, turn) => {
  if (!turn?.runId || !await taskInput(app, userId, turn.runId, ["ask"])) return false;
  const instance = await situationOfRun(app, turn.runId, userId);
  return instance?.status === "active";
};

export function registerSituationTools() {
  def({ name: "save_situation", write: true, readsOwnerData: true, schema: saveSituationArgs,
    description: "新建或修改一条持续跟进的规则（一类会反复发生的事，命中后开一次跟进：建事项、窗口内自己复查、结束写小结）：名字、本人给的说明、一句话描述什么时候开始（recognize，宿主编成触发条件；本人在规则页手改过条件的不会被覆盖）、这一次的群里的回复档、同时进行上限、每天新开次数、每一回的窗口和群里静默几天自动结束；修改提供 id，没写的项不变。和本人说话时叫它“持续跟进的规则”。只有本人明确要求才传 owner_requested=true，否则回复后等本人确认。",
    handler: async (ctx, a) => saveFromChat(ctx, a, await ownTurn(ctx), sp => writeSpace(ctx, sp, "items.edit"), await runLarkChat(ctx)) });

  def({ name: "start_situation", write: true, readsOwnerData: true, schema: startSituationArgs,
    description: "本人明确说某件事已经开始或现在要开始时，用已有持续跟进规则的名字或 id 和这次的范围手动开一次跟进。不要把假设或询问当开始。",
    handler: async (ctx, a) => startFromChat(ctx, a, await ownTurn(ctx), sp => writeSpace(ctx, sp, "items.edit")) });

  def({ name: "read_situation_review", available: assigned, write: false, schema: readSituationReviewArgs,
    description: "分页读本次跟进的只记不发的回复或后来的真人答复；after用next，真人分页另带message，more=false才读完。",
    handler: async (ctx, a) => {
      const i = await situationOfRun(ctx.app, ctx.runId, ctx.userId);
      if (!i) throw new HttpError(403, "只能读取本次持续跟进的复查材料");
      await space(ctx, i.spaceId);
      return JSON.stringify(await readSituationReview(ctx.app, i, a));
    } });

  def({ name: "mark_situation", available: assigned, write: true, schema: markSituationArgs,
    description: "记录这次跟进的业务归属、结局，或判断只记不发的回复是否正确。判断必须带依据，shadow 填本次保存的回复编号。",
    handler: async (ctx, a) => {
      const i = await situationOfRun(ctx.app, ctx.runId, ctx.userId);
      if (!ctx.runId || !i) throw new HttpError(403, "只能记录本次持续跟进的判断");
      await writeSpace(ctx, i.spaceId, "items.edit");
      return markSituation(ctx.app, i, a, ctx.runId);
    } });

  def({ name: "escalate_situation", available: assigned, write: true, schema: escalateSituationArgs,
    description: "持续跟进答不了时选本人的升级场景 id，note 写给接手的人：卡在哪、已查到什么、要你做什么。宿主按名单依次尝试并等待，不自行换人。",
    handler: (ctx, a) => escalateFromTurn(ctx, a, sp => writeSpace(ctx, sp, "items.edit")) });

  def({ name: "update_situation", available: assigned, write: true, schema: updateSituationArgs,
    description: "更新本次运行所在的这一次跟进：现状；title 改成看得懂是哪一次的标题；watch 登记要盯的标识（服务名、发布单名等，出现它们的飞书新消息会送进来）；chat 绑定这一次对应的群；extend_minutes 从现在至少盯多久；summary 交小结并结束这一次，不发群消息；mode 设 lead 主导或 assist 协助。",
    handler: (ctx, a) => updateFromTurn(ctx, a, sp => writeSpace(ctx, sp, "items.edit")) });

  def({ name: "propose_situation", write: true, readsOwnerData: true, schema: proposeSituationArgs,
    available: async (app, userId, turn) => turn?.role === "item-follow" && !!(await taskInput(app, userId, turn.runId, ["item-settle"]))?.situationTeaching,
    description: "事项收尾时提议一条持续跟进的规则：三条以上本人教过的步骤、下次自主做到哪一步，再加名字、说明、一句话描述什么时候开始。只把提议交给本人，不直接启用。",
    handler: (ctx, a) => proposeFromSettle(ctx, a, sp => writeSpace(ctx, sp, "items.edit")) });
}
