import { z } from "zod";
import { setTimeout } from "node:timers/promises";
import { HttpError } from "../../../core/util.ts";
import { answersAlone } from "../../../kernel/identity/visibility/private.ts";
import { submitProposal } from "../../../kernel/proposals/service.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { def } from "../../../kernel/tools/registry.ts";
import { changeLines, planDiff, planKinds, planLines } from "../plan/change.ts";
import { decidesPlan, ownPlace, planEdit, planEditor, planned, planPlace, planSave, planTarget, readSearchPlan, revertSearchPlan, writeSearchPlan } from "../plan/manage.ts";
import { ROUTES } from "../plan/plan.ts";
import { SEARCH_PLAN_KIND } from "../plan/proposal.ts";
import { startTrial, trialOf, trialText } from "../plan/trial.ts";

/** 一次最多等这么久，没试完先回去说一声：再久调用方会当成工具没反应。 */
const WAIT_MS = 50_000;
const WHERE = "不传 space 是全局，传 space 是那个空间自己的。";

/** 只给正在和人说话的主助手：改的是以后所有人的搜索，要有人当场点头。 */
function talking(ctx: ToolContext) {
  if (ctx.role !== "assistant" || ctx.spec) throw new HttpError(403, "只有主助手能看和改检索方式");
}
const bullet = (lines: { label: string; text: string }[], none: string) => lines.length ? lines.map(l => `- ${l.label}：${l.text}`).join("\n") : none;
const STATE = { active: "生效中", replaced: "被后来的替换", reverted: "已退回" };

export function registerSearchPlanTools() {
  def({
    name: "read_search_plan", write: false, schema: planTarget, available: planEditor,
    description: `看设好的检索方式：这一层写了什么、最近改过哪几次、有哪些种类和找法可以写。${WHERE}全局只有主人能看，空间只有能管它的人能看。看不到的人不用先看，直接把想怎么改拿去试。`,
    async handler(ctx, { space }) {
      talking(ctx);
      const { patch, above, history } = await readSearchPlan(ctx.app, await ownPlace(ctx, space)), kinds = planKinds();
      return [
        `${space ? `空间 ${space}` : "全局"}这一层写了：\n${bullet(planLines(patch), "- 没改过，都照默认")}`,
        space && `全局写了（这个空间没写的照它）：\n${bullet(planLines(above), "- 没改过，都照默认")}`,
        history.length && `改过的几次，新的在前：\n${history.slice(0, 5).map(v => `- ${v.created_at.slice(0, 10)}（${STATE[v.state]}）${v.changes.map(d => `${d.label}：${d.after ?? "不再单独说"}`).join("；")}${v.reason ? `。为什么：${v.reason}` : ""}`).join("\n")}`,
        `能写的种类：${kinds.map(k => `${k.name} ${k.label}${k.in.length === 1 ? `（在 ${k.in[0]} 里）` : ""}`).join("、")}`,
        `找法：${Object.entries(ROUTES).map(([name, label]) => `${name} ${label}`).join("、")}`,
      ].filter(Boolean).join("\n\n");
    },
  });
  def({
    name: "try_search_plan", write: false, available: planEditor,
    schema: planEdit.extend({ trial: z.string().max(60).optional().describe("接着等上一次没试完的：只填那次给的编号") }),
    description: `用户说搜索该怎么查（“查数先看口径，聊天只看最近一个月”“搜东西别带代码”）时，先用它试：拿最近真的搜过、结果也用上了的问题，改前改后各查一遍，告诉你当时用上的材料名次变好几条、变差几条，不会存下来。${WHERE}只写要改的几处，别的照现在的。把结果说给他听，他说行再用 save_search_plan 存。`,
    async handler(ctx, { trial: id, space, ...change }) {
      talking(ctx);
      const { trial, over } = trialOf(ctx.app, ctx.userId, id ?? (await startTrial(ctx, await planPlace(ctx, space), change)).id);
      await Promise.race([over, setTimeout(WAIT_MS, undefined, { ref: false })]);
      return `${trialText(trial, !ctx.runId || await answersAlone(ctx.app, ctx.runId))}${trial.result || trial.error ? "" : `\n过一会儿用 try_search_plan 传 trial: "${trial.id}" 接着看。`}`;
    },
  });
  def({
    name: "save_search_plan", write: true, available: planEditor,
    schema: planSave.extend({ revert: z.boolean().optional().describe("true 退回上一版，别的只填 space 和 reason") }),
    description: `把试过、用户也说行的检索方式存下来，下一次搜索就按它查。${WHERE}填的和试的时候一样，reason 写用户为什么要改。他自己定不了的（全局归主人，空间归能管它的人），会改成提给能定的人。revert=true 退回上一版。`,
    async handler(ctx, { space, revert, reason = "", ...change }) {
      talking(ctx);
      const { app, userId } = ctx, place = await planPlace(ctx, space), here = space ? `空间 ${space}` : "全局";
      if (revert) {
        await ownPlace(ctx, space);
        await revertSearchPlan(app, place, reason, userId);
        return `已退回上一版。${here}这一层现在：\n${bullet(planLines((await readSearchPlan(app, place)).patch), "- 没改过，都照默认")}`;
      }
      if (await decidesPlan(ctx, place)) {
        const { patch, old } = await planned(app, place, change);
        await writeSearchPlan(app, place, change, reason, ctx.actor, userId);
        return `存好了，${here}从下一次搜索起照新的来：\n${planDiff(old?.patch ?? {}, patch).map(d => `- ${d.label}：${d.before ?? "没单独说"} → ${d.after ?? "不再单独说"}`).join("\n")}\n不合适就用 revert=true 退回。`;
      }
      const p = await submitProposal(app, { userId, runId: ctx.runId }, { kind: SEARCH_PLAN_KIND, input: { space, reason, ...change } });
      return `${here}的检索方式他自己定不了，${p.state === "draft" ? "可眼下也没有人能定，先留成他的草稿" : `已经提给${space ? "能管这个空间的人" : "主人"}，同意了才生效`}：\n${bullet(changeLines(change), "")}`;
    },
  });
}
