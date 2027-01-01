import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { requirePerm } from "../../../kernel/identity/permissions.ts";
import { authorizeOrganization } from "../organize/apply.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { taskInput, taskTool, wikiSpace } from "../../../kernel/tools/turn.ts";
import { type Batch, batchKey } from "../organize/batches.ts";
import { inspectOrganization } from "../organize/inspect.ts";
import { currentBatch, planSchema, resolvePlan } from "../organize/plan.ts";
import { proposeCombinedPage } from "../proposals/merge.ts";

const def = moduleDef("wiki");
const available = taskTool("wiki-organizer", "wiki-organize");
export type Combination = { keep: string; merge: string; id: string };
export function protectedSlugs(output: Record<string, unknown>) {
  return ((output.combinations ?? []) as Combination[]).flatMap(c => [c.keep, c.merge]);
}

async function assignment(ctx: ToolContext) {
  if (ctx.role !== "wiki-organizer" || !ctx.runId || ctx.view || !await taskInput(ctx.app, ctx.userId, ctx.runId, ["wiki-organize"]))
    throw new HttpError(403, "只能在本次 Wiki 目录整理中提交");
  const space = await wikiSpace(ctx);
  const job = await authorizeOrganization(ctx.app, ctx.runId, space, ctx.userId);
  const batch = job.output.directoryBatch as Batch | undefined;
  if (job.spaceId !== space || !batch || job.output.directoryApplied) throw new HttpError(409, "找不到本轮目录清单，请重新检查");
  await requirePerm(ctx.app, ctx.userId, "wiki.view", space);
  return { job, batch, space, scan: await inspectOrganization(ctx.app, space) };
}

export function registerWikiOrganizationTools() {
  def({
    name: "submit_organization", write: true, available,
    description: "按本轮编号一次交齐 Wiki 整理计划，同用途的页分组。可在本轮结束前重新提交整份计划，核对修订后统一移动。保留原因写入 keep。",
    schema: planSchema,
    handler: async (ctx, plan) => {
      const { job, batch, scan } = await assignment(ctx);
      const { moves } = await resolvePlan(ctx.app, scan, batch, plan, ctx.userId, protectedSlugs(job.output));
      const relocations = moves.filter(m => m.from !== m.to).length;
      await setRunOutput(ctx.app, job.id, { directoryPlan: plan });
      return `已核对 ${batch.pages.length} 页，计划移动 ${relocations} 页，原地调整栏目 ${moves.length - relocations} 页，留在原处且不改栏目 ${batch.pages.length - moves.length} 页。结束时再核对并执行。`;
    },
  });
  def({
    name: "propose_page_merge", write: true, available,
    description: "已读两页并核实同一主题后，提交含双方证据的完整合并稿，等管理者决定。keep、merge 填本轮编号，原链接按保留页位置解释。两页都列入 keep 保留原位置。",
    schema: z.strictObject({
      batch: z.string(), keep: z.int().positive(), merge: z.int().positive(),
      title: z.string().trim().min(1).max(200).optional(), summary: z.string().trim().min(1).max(600).optional(),
      reason: z.string().trim().min(1).max(600), body: z.string().trim().min(1).max(100000),
    }),
    handler: async (ctx, input) => {
      const { job, batch, scan, space } = await assignment(ctx);
      if (input.batch !== batchKey(batch)) throw new HttpError(409, "请核对当前批次码");
      const rows = currentBatch(scan, batch), left = rows[input.keep - 1], right = rows[input.merge - 1];
      if (!left || !right || left === right || left.example || right.example || left.guide || right.guide) throw new HttpError(400, "请选本轮中不同的两篇普通知识页");
      const prior = (job.output.combinations ?? []) as Combination[];
      const locked = protectedSlugs(job.output);
      if (locked.includes(left.slug) || locked.includes(right.slug)) throw new HttpError(409, "这两页中已有整合稿待决定");
      if (job.output.directoryPlan) await resolvePlan(ctx.app, scan, batch, planSchema.parse(job.output.directoryPlan), ctx.userId,
        [...locked, left.slug, right.slug]);
      const { id } = await proposeCombinedPage(ctx.app, {
        runId: job.id, spaceId: space, userId: ctx.userId, keep: left.slug, merge: right.slug, keepHash: left.hash, mergeHash: right.hash,
        title: input.title, summary: input.summary, reason: input.reason, body: input.body,
      });
      await setRunOutput(ctx.app, job.id, { combinations: [...prior, { id, keep: left.slug, merge: right.slug }] });
      return `已提交正文整合提议 ${id}，原有两页未改，仍须把两页列入本批保留清单。`;
    },
  });
}
