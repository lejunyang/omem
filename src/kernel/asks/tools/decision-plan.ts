import { HttpError } from "../../../core/util.ts";
import { submitProposal } from "../../proposals/service.ts";
import { def } from "../../tools/registry.ts";
import { planSource } from "../plans/layers.ts";
import { planEditor, planQuery, proposePlan, readDecisionPlan, saveDecisionPlan, savePlan } from "../plans/manage.ts";

export function registerDecisionPlanTools() {
  def({
    name: "read_decision_plan", schema: planQuery,
    description: "查看精读轻判（task=ingest-precheck）或巡检预查（task=heartbeat-precheck）对当前用户生效的题目、锁定项和各层修改。可用 chat 指定会话 id 或材料 id。",
    handler(ctx, args) {
      if (ctx.role !== "assistant" && ctx.role !== planSource(args.task).proposer) throw new HttpError(403, "只有主助手和执行这份方案的角色可以查看判断方案");
      const { disabled, ...view } = readDecisionPlan(ctx, args).view;
      if (!disabled.length) return JSON.stringify(view);
      const scope = { global: "全局", chat: "会话", member: "个人" };
      const lines = disabled.map(q => `${q.id}（${scope[q.disabledIn]}层停用，${q.canEnable ? "可恢复" : "由本人恢复"}）${q.instructions}`);
      return JSON.stringify({ ...view, disabled: lines }, null, 2);
    },
  });
  def({
    name: "save_decision_plan", schema: savePlan, write: true, available: planEditor,
    description: "用户明确要求改精读轻判（task=ingest-precheck）或巡检预查（task=heartbeat-precheck）时用。先查 read_decision_plan，只传要改的项和 reason。成员限 mine，本人可设 global 或 chat。返回近 7 天回放和生效方案。7 天内用 revert=true 撤回。",
    async handler(ctx, args) {
      if (ctx.role !== "assistant" || ctx.spec) throw new HttpError(403, "只有主助手可以保存判断方案");
      return JSON.stringify(await saveDecisionPlan(ctx, args, ctx.actor));
    },
  });
  def({
    name: "propose_decision_plan", schema: proposePlan, write: true,
    description: "精读可提议改 ingest-precheck，巡检可提议改 heartbeat-precheck。限 global 层或本批会话的 chat 层。填写 reason，宿主回放最近 7 天，本人采纳后生效。",
    async handler(ctx, args) {
      const source = planSource(args.task);
      if (ctx.role !== source.proposer) throw new HttpError(403, `只有执行${source.label}的角色可以提议修改这份方案`);
      if (args.scope === "chat") {
        if (!args.chat) throw new HttpError(400, "请指定会话 id 或材料 id");
        args.chat = source.resolveChat(ctx.app, args.chat, ctx.userId, ctx.spaces);
      }
      const p = await submitProposal(ctx.app, { userId: ctx.userId, runId: ctx.runId }, { kind: "decision-plan", input: args });
      return JSON.stringify({ ref: p.ref, state: p.state, change: p.change });
    },
  });
}
