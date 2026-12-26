import { one } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { submitProposal } from "../../proposals/service.ts";
import { def } from "../../tools/registry.ts";
import { planSource } from "../plans/layers.ts";
import { listDecisionPlans, planEditor, planQuery, proposePlan, readDecisionPlan, saveDecisionPlan, savePlan } from "../plans/manage.ts";

const pickHelp = "add 填 id、instructions（一道是非题，写清哪类情况答是），有主问题的方案还要填 pick：答是就按哪种结论处理，取值看 combine.order。没有主问题的方案 pick 只能填 no（答是就不做），不填就和内置题一起算。有主问题时只能用 edit 改它的 instructions 和已有选项的说明，不能停用。";

export function registerDecisionPlanTools() {
  def({
    name: "read_decision_plan", write: false, schema: planQuery.extend({ task: planQuery.shape.task.optional() }),
    description: "不传 task 时列出有哪些判断、各判什么、答了会怎样；传 task 看这一份现在的题、锁定项和各层修改。chat 填会话 id 或材料 id，看这个会话的；space 填空间 id，看那个空间加的题（空间管理者，只有能按空间加题的方案）。scene.questionId 是主问题，combine.order 是它的几种结论，从不管排到要管。",
    async handler(ctx, { task, ...rest }) {
      if (!task) {
        if (ctx.role !== "assistant" || ctx.spec) throw new HttpError(403, "只有主助手可以列出判断方案");
        return JSON.stringify((await listDecisionPlans(ctx)).map(({ task, label, about, outcomes }) => ({ task, 判什么: label, 说明: about, 结论: outcomes })), null, 2);
      }
      const args = { task, ...rest }, source = planSource(task);
      // 接手消息的后台主助手只读自己的方案。工具清单还会按后端能力裁剪。
      const assistant = ctx.role === "assistant" &&
        !(ctx.runId && await one(ctx.app.db, "select 1 from runs where id=? and kind='agent'", ctx.runId));
      if (ctx.spec || (!assistant && (!source.proposer || ctx.role !== source.proposer)))
        throw new HttpError(403, "只有主助手和执行这份方案的角色可以查看判断方案");
      const { disabled, ...view } = (await readDecisionPlan(ctx, args)).view;
      if (!disabled.length) return JSON.stringify(view);
      const scope = { global: "全局", space: "空间", chat: "会话", member: "个人" };
      const lines = disabled.map(q => `${q.id}（${scope[q.disabledIn]}层停用，${q.canEnable ? "可恢复" : "由本人恢复"}）${q.instructions}`);
      return JSON.stringify({ ...view, disabled: lines }, null, 2);
    },
  });
  def({
    name: "save_decision_plan", schema: savePlan, write: true, available: planEditor,
    description: "用户说哪类事不要再来问、不要记、不要推，或哪类一定要，就用它给对应的判断加一道题；也用来改问法、停用题。先用 read_decision_plan 找到对应的 task 并看现有的题，只传要改的项和 reason。成员限 mine，本人用 global，能按会话分的可用 chat，空间管理者给自己空间加题用 space 并传 space。返回近 7 天回放和生效方案，7 天内用 revert=true 撤回。" + pickHelp,
    async handler(ctx, args) {
      if (ctx.role !== "assistant" || ctx.spec) throw new HttpError(403, "只有主助手可以保存判断方案");
      return JSON.stringify(await saveDecisionPlan(ctx, args, ctx.actor));
    },
  });
  def({
    name: "propose_decision_plan", schema: proposePlan, write: true,
    description: "整理可提议改 ingest-precheck 和 ingest-kind，巡检可提议改 heartbeat-precheck，接手有人找你的主助手可提议改 triage。限 global 层或本批会话的 chat 层。填写 reason，宿主回放最近 7 天，本人采纳后生效。" + pickHelp,
    async handler(ctx, args) {
      const source = planSource(args.task);
      if (!source.proposer || ctx.role !== source.proposer || ctx.spec) throw new HttpError(403, `只有执行「${source.label}」的角色可以提议改它`);
      if (args.scope === "chat") {
        if (!args.chat) throw new HttpError(400, "请指定会话 id 或材料 id");
        args.chat = await source.resolveChat(ctx.app, args.chat, ctx.userId, ctx.spaces);
      }
      const p = await submitProposal(ctx.app, { userId: ctx.userId, runId: ctx.runId }, { kind: "decision-plan", input: args });
      return JSON.stringify({ ref: p.ref, state: p.state, change: p.change });
    },
  });
}
