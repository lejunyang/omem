import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";

const count = z.number().int().nonnegative().max(10000);
export const pairMergeSchema = z.object({ agreed: count, oneSided: count, conflicts: count, resolved: count, unresolved: count })
  .refine(s => s.resolved + s.unresolved <= s.oneSided + s.conflicts, { message: "已核对和留给本人的条数不能超过不一致的要点数" });
export type PairMerge = z.infer<typeof pairMergeSchema>;
export type DoubleReason = "no-ai" | "capacity" | "quota" | "second-failed" | "timeout" | "merge-failed" | "cancelled";
export type PairDouble = { run_id: string; at: string; conversation_id: string; second_run_id: string | null; second_ai: string | null;
  merge_run_id: string | null; result: "running" | "merged" | "first" | "cancelled"; reason: DoubleReason | null; detail: string | null;
  agreed: number | null; one_sided: number | null; conflicts: number | null; resolved: number | null; unresolved: number | null; wait_ms: number | null };
export const pairDouble = async (app: App, runId: string) => (await one<PairDouble>(app.db, "select * from pair_doubles where run_id=?", runId))!;
const mergers = new WeakMap<App, Map<string, { parent: string; user: string }>>();
export function bindPairMerge(app: App, runId: string, parent: string, user: string) {
  let map = mergers.get(app); if (!map) mergers.set(app, map = new Map());
  map.set(runId, { parent, user });
  return () => map!.delete(runId);
}
export async function addPairMerge(ctx: { app: App; runId: string | null; userId: string }, summary: PairMerge) {
  const binding = ctx.runId && mergers.get(ctx.app)?.get(ctx.runId);
  if (!binding || binding.user !== ctx.userId) throw new HttpError(403, "只有本轮 Pair 合成可以交摘要");
  const changed = (await run(ctx.app.db, `update pair_doubles set agreed=?,one_sided=?,conflicts=?,resolved=?,unresolved=?
    where run_id=? and merge_run_id=? and result='running' and agreed is null`,
    summary.agreed, summary.oneSided, summary.conflicts, summary.resolved, summary.unresolved, binding.parent, ctx.runId)).changes;
  if (!changed) throw new HttpError(409, "本轮已交摘要或双答已结束");
  return "已记录摘要，最终回答照常输出。";
}
export async function doubleSummary(app: App, runId: string) {
  const r = await pairDouble(app, runId);
  return { double: { secondRunId: r.second_run_id, secondAI: r.second_ai ? JSON.parse(r.second_ai) : null,
    mergeRunId: r.merge_run_id, result: r.result, reason: r.reason, waitMs: r.wait_ms,
    summary: r.agreed === null ? null : { agreed: r.agreed, oneSided: r.one_sided!, conflicts: r.conflicts!, resolved: r.resolved!, unresolved: r.unresolved! } } };
}
export async function prunePairDoubles(app: App, at = Date.now()) {
  return Number((await run(app.db, "delete from pair_doubles where run_id in (select run_id from pair_doubles where at<? order by at limit 2000)",
    new Date(at - 90 * 86400_000).toISOString())).changes);
}
