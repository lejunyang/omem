import type { App } from "../../../core/app.ts";
import { dbTurn, tx } from "../../../core/db.ts";
import { getRun, setRunOutput } from "../../../kernel/agent/run/runs.ts";
import { getSpace } from "../../../core/spaces.ts";
import { HttpError } from "../../../core/util.ts";
import { audit, requirePerm } from "../../../kernel/identity/permissions.ts";
import { requireSpaceJob } from "../../../kernel/identity/space-jobs.ts";
import { runReadScope, runUser } from "../../../kernel/identity/run-subjects.ts";
import { wikiWritesItself } from "../auto-writing.ts";
import { movePages } from "../store.ts";
import { type Batch, recordReview } from "./batches.ts";
import { inspectOrganization } from "./inspect.ts";
import { planSchema, resolvePlan } from "./plan.ts";

export async function authorizeOrganization(app: App, runId: string, space: string, userId: string) {
  const job = await getRun(app, runId);
  if (job.kind !== "wiki-organize" || !["running", "queued"].includes(job.status) || job.spaceId !== space
    || userId !== await runUser(app, runId) || !(await runReadScope(app, runId, [space])).includes(space))
    throw new HttpError(403, "本次目录整理已停止或空间权限发生变化");
  const sp = await getSpace(app, space);
  if (sp.kind === "worktree") throw new HttpError(403, "临时工作区不能整理 Wiki");
  if (job.input.auto) {
    await requireSpaceJob(app, job);
    if (!wikiWritesItself(app) || sp.settings.autoOrganize === false) throw new HttpError(409, "自动整理已经关闭");
  }
  await requirePerm(app, userId, "wiki.view", space);
  await requirePerm(app, userId, "wiki.write", space);
  return job;
}

export type Receipt = {
  examined: number; moved: number; filed: number; retained: number; linksFixed: number; remaining: number;
  changes: { from: string; to: string; section: string }[];
};

/** 工具交回整批以后才执行。校验、批量改链、写入回执和进度共用一次事务，取消或失败不会跳过这一批。 */
export async function applyOrganization(app: App, runId: string, space: string, userId: string) {
  return dbTurn(() => tx(app.db, async () => {
    const job = await authorizeOrganization(app, runId, space, userId);
    if (job.output.directoryApplied) return job.output.directoryApplied as Receipt;
    if (!job.output.directoryBatch || !job.output.directoryPlan) throw new HttpError(409, "这轮还没有交齐整理计划");
    const batch = job.output.directoryBatch as Batch, plan = planSchema.parse(job.output.directoryPlan);
    const scan = await inspectOrganization(app, space);
    const { moves, targets, locked } = await resolvePlan(app, scan, batch, plan, userId);
    const { linksFixed } = moves.length ? await movePages(app, space, moves.map(({ from, to }) => ({ from, to })), {
      userId, actor: "agent", message: `按目录提纲整理 ${space} 的 ${moves.length} 页（${runId}）`,
      placements: new Map(moves.map(m => [m.from, { section: m.section, revision: m.revision, guide: m.guide }])),
      protectedSlugs: locked,
    }) : { linksFixed: 0 };
    const after = moves.length ? await inspectOrganization(app, space) : scan;
    const actual = new Map(after.all.map(p => [p.slug, p]));
    for (const change of moves) {
      const p = actual.get(change.to);
      if (!p || (change.guide ? !p.guide : p.section !== change.section || p.flags.includes("misplaced"))) throw new HttpError(409, "移动后目录或栏目不符，已撤回本批");
    }
    const remaining = await recordReview(app, scan, after, batch, targets, !job.input.auto && !job.input.round);
    const moved = moves.filter(m => m.from !== m.to).length;
    const receipt: Receipt = { examined: batch.pages.length, moved, filed: moves.length - moved,
      retained: targets.size - moves.length, linksFixed, remaining,
      changes: moves.map(({ from, to, section }) => ({ from, to, section })) };
    await audit(app, userId, "wiki.organize", space, { runId, ...receipt });
    await setRunOutput(app, runId, { directoryApplied: receipt });
    return receipt;
  }));
}
