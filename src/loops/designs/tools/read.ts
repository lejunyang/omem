import { seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { canRead, writeSpace, space, inScope } from "../../../kernel/tools/scope.ts";
import { HttpError } from "../../../core/util.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { executionSchema } from "../../../kernel/agent/execution.ts";
import { toolExecution } from "../../../kernel/tools/named-ai.ts";
import { policyScope } from "../../../kernel/agent/prompt/ai-policy.ts";
import { getItem } from "../../../context/items/store.ts";
import { beneficiaryFor } from "../../../kernel/identity/run-subjects.ts";
import { itemFor } from "../../../context/items/tools/requirements.ts";
import { ownerAskedThisTurn } from "../../../kernel/tools/turn.ts";

// ---- designs (src/designs, docs/v2/loops/coding/coding-plan.md) ------------------------------------------------

// The designs module's tools (src/loops/designs/module.ts): in the registry only while it is on.
const def = moduleDef("designs");

/** A design this run may read (its space in the read scope). */
export async function readableDesign(ctx: ToolContext, id: string) {
  const { getDesign } = await import("../store.ts");
  const d = await getDesign(ctx.app, id);
  if (!await canRead(ctx, d.spaceId)) throw new HttpError(403, `本次任务不能访问方案 ${id} 所在的空间 ${d.spaceId}`);
  return d;
}

function registerDesignReviewTools() {
  def({
    name: "assess_design",
    description: "跟进别人写的技术方案：让写方案的角色（tech-designer）读文档和要改的仓库，如实提取作者决定了什么、回到代码核对事实，再逐个写意见（问题、风险、改进、要问作者的），交成一份“别人的方案”。后台运行，完成后通知本人，结果也回到这个会话。文档要先是材料（飞书文档或网页先 import_url）；有事项就挂上。文档更新后对同一份方案再调用（传 design_id），上一版的意见会逐条给出现在的状态。返回运行 id 和方案 id。",
    write: true,
    schema: z.object({
      title: z.string().min(1).max(200).describe("方案的名字，一般是文档标题"),
      sources: z.array(z.string().min(1)).min(1).max(10).describe("方案文档：src:<材料 id>、材料 id，或已收进来的文档链接"),
      repo_spaces: z.array(z.string()).max(10).optional().describe("方案要改的代码仓库空间 id，用来核对事实"),
      item_id: z.string().optional().describe("这份方案所属的事项"),
      space: z.string().optional().describe("方案放在哪个空间，默认事项的空间，否则当前空间"),
      author: z.string().max(80).optional().describe("方案作者（显示名）"),
      note: z.string().max(4000).optional().describe("本人关心的点：要重点看什么、担心什么"),
      design_id: z.string().optional().describe("重新评估已有的别人的方案（文档更新后）"),
      execution: executionSchema.optional().describe("评估用哪个 AI；不给时按 tech-designer 角色的设置"),
    }),
    handler: async (ctx, a) => {
      const userId = beneficiaryFor(ctx);
      const execution = await toolExecution(ctx, a.execution, userId, policyScope(ctx.app, "design"));
      const item = a.item_id ? await getItem(ctx.app, await itemFor(ctx, a.item_id)) : null;
      const target = await writeSpace(ctx, a.space ?? item?.spaceId);
      const repos = [...new Set(await seqMap(a.repo_spaces ?? [], (id) => space(ctx, id)))];
      const as = await import("../assess.ts");
      const sources = await as.resolveDesignSources(ctx.app, a.sources, { userId, spaces: ctx.spaces });
      if (a.design_id) await readableDesign(ctx, a.design_id);
      const { design, run: r } = await as.startAssessment(ctx.app, {
        title: a.title, sources, repos, spaceId: target, userId, itemId: item?.id, author: a.author, note: a.note, designId: a.design_id, parentId: ctx.runId, ai: execution, readable: ctx.spaces,
      });
      return `已开始评估，运行 ${r.id}，方案 ${design.id}${design.revision ? `（第 ${design.revision + 1} 版）` : ""}；完成后会通知本人，结果也会回到这里。`;
    },
  });

  def({
    name: "settle_design",
    description: "处理一份方案。自己的方案（等确认时）：approve 通过、comment 提意见（写 text，回到写方案的会话改一版）、rethink 换个思路；转达本人原话时 owner_words=true（这一轮本人说了才行）。没有本人原话时，只有设置为“由助手确认”且方案里没有要本人定的问题，才能自己 approve / comment / rethink。answer 回答某个决定的问题（decision + text，要本人原话）。concern 标一条意见的状态（concern + state + note），别人的方案和自己的都可以。",
    write: true,
    schema: z.object({
      design_id: z.string(),
      action: z.enum(["approve", "comment", "rethink", "answer", "concern"]),
      text: z.string().max(4000).optional().describe("comment：意见；rethink：想换成什么思路；answer：回答（选项原文或本人的话）"),
      owner_words: z.boolean().optional().describe("true：转达本人这一轮说的话"),
      answers: z.record(z.string(), z.string().max(1000)).optional().describe("approve / comment 时一起回答的问题：{ D2: \"按金额比例\" }"),
      decision: z.string().optional().describe("answer：决定 id，如 D2"),
      concern: z.string().optional().describe("concern：意见 id，如 C3"),
      state: z.enum(["open", "resolved", "dropped"]).optional().describe("concern：现在的状态"),
      note: z.string().max(1000).optional().describe("concern：为什么（怎么解决的、为什么不再成立）"),
    }),
    handler: async (ctx, a) => {
      const s = await import("../store.ts");
      const d = await readableDesign(ctx, a.design_id);
      await inScope(ctx, d.spaceId, "方案");
      if (d.userId && d.userId !== beneficiaryFor(ctx)) throw new HttpError(403, "只能处理本人的方案");
      const ownerSaid = await ownerAskedThisTurn(ctx);
      if (a.owner_words && !ownerSaid) throw new HttpError(400, "这一轮没有本人的消息，不能当成本人原话转达；要本人定的先问本人（ask_user）");
      const byOwner = !!a.owner_words;
      if (a.action === "concern") {
        if (!a.concern || !a.state) throw new HttpError(400, "concern 要写 concern（意见 id）和 state");
        const after = await s.setConcernState(ctx.app, d.id, a.concern, { state: a.state, note: a.note, by: byOwner ? "owner" : "assistant" });
        const { designLine } = await import("../render.ts");
        return `已把 ${a.concern} 标为 ${a.state}。现在：${designLine(after)}`;
      }
      if (a.action === "answer") {
        if (!a.decision || !a.text?.trim()) throw new HttpError(400, "answer 要写 decision（决定 id）和 text");
        if (!byOwner) throw new HttpError(403, "决定上的问题由本人定：本人回答后用 owner_words=true 转达");
        await s.answerQuestion(ctx.app, d.id, a.decision, a.text);
        return `已记下本人对 ${a.decision} 的回答。${d.status === "review" ? "其余问题都答了以后再转达通过。" : ""}`;
      }
      if (!byOwner) {
        if (s.designSettings(ctx.app).confirm !== "assistant") throw new HttpError(403, "方案由本人确认（设置 agents.design.confirm = owner）：把方案和要定的问题告诉本人，本人说了再用 owner_words=true 转达");
        if (Object.keys(a.answers ?? {}).length) throw new HttpError(403, "决定上的问题由本人定，不能自己回答");
        if (s.designCounts(d.body).questions) throw new HttpError(403, "方案里有要本人定的问题，要本人确认");
      }
      const after = await s.decideDesign(ctx.app, d.id, { action: a.action, text: a.text, answers: a.answers, by: byOwner ? "owner" : "assistant" });
      return a.action === "approve" ? `方案 ${d.id} 已通过（第 ${after.revision} 版）。` : `已把${a.action === "rethink" ? "“换个思路”" : "意见"}记在方案 ${d.id} 上，写方案的会话会按它改一版。`;
    },
  });
}

registerDesignReviewTools();
