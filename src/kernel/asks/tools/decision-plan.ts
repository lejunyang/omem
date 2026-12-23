import { one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { submitProposal } from "../../proposals/service.ts";
import { def } from "../../tools/registry.ts";
import { planSource } from "../plans/layers.ts";
import { planEditor, planQuery, proposePlan, readDecisionPlan, saveDecisionPlan, savePlan } from "../plans/manage.ts";

const choiceHelp = "triage 主问题可用 edit 改 instructions 和 options 中已有选项的说明，不能停用。加题填 id、instructions、atLeast（notify 或 handle），答是且把握达标时只往更谨慎的选项调。";

export function registerDecisionPlanTools() {
  def({
    name: "read_decision_plan", schema: planQuery,
    description: "查看生效的题目、锁定项和各层修改。task 选精读轻判 ingest-precheck、巡检预查 heartbeat-precheck、本人已经知道 notify-known（仅本人全局）或有人找你 triage。文档归队 doc-homing 决定成员的飞书文档现在该不该归到团队空间，space 填空间 id 看那个空间加的题（空间管理者）。chat 填会话 id 或材料 id。triage 的 scene.questionId 指主问题，combine.order 按谨慎程度从低到高排列。",
    handler(ctx, args) {
      const source = planSource(args.task);
      // 接手消息的后台主助手只读自己的方案。工具清单还会按后端能力裁剪。
      const assistant = ctx.role === "assistant" &&
        !(ctx.runId && one(ctx.app.db, "select 1 from runs where id=? and kind='agent'", ctx.runId));
      if (ctx.spec || (!assistant && (!source.proposer || ctx.role !== source.proposer)))
        throw new HttpError(403, "只有主助手和执行这份方案的角色可以查看判断方案");
      const { disabled, ...view } = readDecisionPlan(ctx, args).view;
      if (!disabled.length) return JSON.stringify(view);
      const scope = { global: "全局", space: "空间", chat: "会话", member: "个人" };
      const lines = disabled.map(q => `${q.id}（${scope[q.disabledIn]}层停用，${q.canEnable ? "可恢复" : "由本人恢复"}）${q.instructions}`);
      return JSON.stringify({ ...view, disabled: lines }, null, 2);
    },
  });
  def({
    name: "save_decision_plan", schema: savePlan, write: true, available: planEditor,
    description: "用户明确要求改判断方案时用。task 选 ingest-precheck、heartbeat-precheck、notify-known（仅本人全局）、triage 或 doc-homing。doc-homing 加的题答是的文档不归过去，空间管理者用 scope=space 并传 space。先查 read_decision_plan，只传要改的项和 reason。成员限 mine，本人可设 global 或 chat。返回近 7 天回放和生效方案。7 天内用 revert=true 撤回。" + choiceHelp,
    async handler(ctx, args) {
      if (ctx.role !== "assistant" || ctx.spec) throw new HttpError(403, "只有主助手可以保存判断方案");
      return JSON.stringify(await saveDecisionPlan(ctx, args, ctx.actor));
    },
  });
  def({
    name: "propose_decision_plan", schema: proposePlan, write: true,
    description: "精读可提议改 ingest-precheck，巡检可提议改 heartbeat-precheck，接手有人找你的主助手可提议改 triage。限 global 层或本批会话的 chat 层。填写 reason，宿主回放最近 7 天，本人采纳后生效。" + choiceHelp,
    async handler(ctx, args) {
      const source = planSource(args.task);
      if (!source.proposer || ctx.role !== source.proposer || ctx.spec) throw new HttpError(403, `只有执行${source.label}的角色可以提议修改这份方案`);
      if (args.scope === "chat") {
        if (!args.chat) throw new HttpError(400, "请指定会话 id 或材料 id");
        args.chat = source.resolveChat(ctx.app, args.chat, ctx.userId, ctx.spaces);
      }
      const p = await submitProposal(ctx.app, { userId: ctx.userId, runId: ctx.runId }, { kind: "decision-plan", input: args });
      return JSON.stringify({ ref: p.ref, state: p.state, change: p.change });
    },
  });
}
