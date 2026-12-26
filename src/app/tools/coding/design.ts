import { seqFilter } from "../../../core/seq.ts";
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { canReadRun } from "../../../kernel/identity/permissions.ts";
import { HttpError } from "../../../core/util.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { designBodySchema } from "../../../loops/designs/types.ts";
import { requireItem } from "../../../context/items/access.ts";
import { canRead } from "../../../kernel/tools/scope.ts";
import { citeText } from "../../../context/sources/links/cite-anchors.ts";
import { readableDesign } from "../../../loops/designs/tools/read.ts";

// The designs module's tools (src/loops/designs/module.ts): in the registry only while it is on.
const def = moduleDef("designs");

/** The design a run is about: one bound to it, else the one its delegation or branch review is based on. */
async function designOfRunId(ctx: ToolContext, runId: string) {
  const s = await import("../../../loops/designs/store.ts");
  if (!await canReadRun(ctx.app, ctx.userId, runId)) throw new HttpError(404, "找不到运行");
  const r = await getRun(ctx.app, runId);
  const bound = (r.input as { designId?: string }).designId;
  if (typeof bound === "string") return s.getDesign(ctx.app, bound);
  if (r.kind === "code" || (r.kind === "review" && typeof r.input.codeRunId === "string")) {
    const { workRootOf } = await import("../../../loops/coding/tasks/code-tasks.ts");
    const d = await s.designOfWork(ctx.app, await workRootOf(ctx.app, r.id));
    if (d) return d;
  }
  throw new HttpError(404, `运行 ${runId} 没有对应的方案`);
}

function registerDesignDraftTools() {
  def({
    name: "submit_design",
    description:
      "交一版方案：写进这次运行绑定的方案（编码前写的方案、评估别人的方案、编码后的变更说明、分支评审的拆分），版本号加一。方案是一组决定，前面三段很短：facts 影响方案的事实（每条带依据）、matrix 跨决定的整体行为表、gaps 和要求不一致的地方。每个决定按种类（add / change / remove / refactor）填它的栏目，每栏一句 brief，约定给 code（只写类型、接口参数和返回字段、表和列、配置项的签名和字段，一个决定不超过 30 行），行为给 table（行是情况，列是预期结果）。写边界上的东西，不写函数体、控制流、变量名、怎么拆文件、测试代码。要本人定的写 question（选项和建议）。评估别人的方案：文档没写的栏目留空，文档没写但实现时必须定的决定标 stated=false，意见写进 concerns（带位置和依据）；重新评估时上一版每条意见都要带 id 和现在的状态。再调用会再交一版。",
    schema: designBodySchema.extend({ note: z.string().max(1000).optional().describe("这一版改了什么（第一版不用写）") }),
    handler: async (ctx, a) => {
      const me = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      const s = await import("../../../loops/designs/store.ts");
      // Bound by the run (an assessment), else the design of the delegation or branch review it works for.
      let designId = me ? (me.input as { designId?: string }).designId : undefined;
      const { codeRunOf } = await import("../../../loops/coding/review/review-chain.ts");
      const code = me && (me.kind === "code" || me.kind === "review") ? await codeRunOf(ctx.app, me.id) : null;
      if (code) {
        const { workRootOf } = await import("../../../loops/coding/tasks/code-tasks.ts");
        designId = (await s.designForWork(ctx.app, await workRootOf(ctx.app, code.id)))?.id ?? designId;
      }
      if (!me || typeof designId !== "string")
        throw new HttpError(400, "这次运行没有绑定方案：submit_design 只在写方案、评估别人的方案、编码后交变更说明或分支评审拆分的运行里用");
      // Only the designer writes an own or someone else's design; the coder and the split write change descriptions.
      const target = await s.getDesign(ctx.app, designId);
      if (target.origin !== "derived" && ctx.role !== "tech-designer")
        throw new HttpError(400, `这次${code && !(code.input as { branches?: unknown }).branches ? "交办照方案" : "评审对照方案"} ${target.id} 做，不交变更说明：${code && (code.input as { branches?: unknown }).branches ? "拆分用 submit_change_points 的 decisions 把文件归到决定上" : "偏差和更简单的做法写在 finish_task 里"}`);
      const { note, ...body } = a;
      const { submitRevision } = s;
      const { designLine } = await import("../../../loops/designs/render.ts");
      const d = await submitRevision(ctx.app, designId, body, { runId: me.id, note });
      return `已收下方案 ${d.id} 第 ${d.revision} 版：${designLine(d)}。决定 ${d.body.decisions.map((x) => x.id).join("、")}${(d.body.concerns?.length || d.body.decisions.some((x) => x.concerns?.length)) ? "；意见编号见 read_design" : ""}。`;
    },
  });

  def({
    name: "read_design",
    write: false,
    description: "读一份方案（自己的方案、别人的方案的评估、变更说明）：事实、整体行为表、不一致的地方、整体意见，逐个决定的栏目（约定片段和行为表）、不选的做法、要本人定的问题、意见和状态。design_id 直接取；run_id 取这次交办 / 分支评审 / 评估运行对应的；item_id 取事项上最新的一份。",
    schema: z.object({
      design_id: z.string().optional(),
      run_id: z.string().optional().describe("交办、分支评审或评估运行的任一运行 id"),
      item_id: z.string().optional(),
      revision: z.number().int().min(1).optional().describe("看第几版，默认最新"),
      brief: z.boolean().optional().describe("true：每栏只要一句话"),
    }),
    handler: async (ctx, a) => {
      const s = await import("../../../loops/designs/store.ts");
      const { designMarkdown } = await import("../../../loops/designs/render.ts");
      let d;
      if (a.design_id) d = await readableDesign(ctx, a.design_id);
      else if (a.run_id) d = await readableDesign(ctx, (await designOfRunId(ctx, a.run_id)).id);
      else if (a.item_id) {
        const item = await requireItem(ctx.app, a.item_id, ctx.userId, "read");
        if (!await canRead(ctx, item.spaceId) || item.userId !== ctx.userId) throw new HttpError(403, "不能读这个事项");
        const list = await seqFilter(await s.designsOfItem(ctx.app, item.id), (x) => canRead(ctx, x.spaceId));
        if (!list.length) throw new HttpError(404, `事项 ${item.id} 上没有方案`);
        d = list[0];
        if (list.length > 1) return `${await citeText(ctx.app, `design:${d.id}@${a.revision ?? d.revision}`, await designMarkdown(ctx.app, d, { revision: a.revision, mode: a.brief ? "brief" : "full" }))}\n\n---\n\n事项上还有：${list.slice(1).map((x) => `${x.id}《${x.title}》（${x.origin}，${x.status}）`).join("、")}`;
      } else throw new HttpError(400, "给 design_id、run_id 或 item_id 之一");
      return citeText(ctx.app, `design:${d.id}@${a.revision ?? d.revision}`, await designMarkdown(ctx.app, d, { revision: a.revision, mode: a.brief ? "brief" : "full" }));
    },
  });
}

registerDesignDraftTools();
