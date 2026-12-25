import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import type { PairRecord } from "./pair-notes.ts";

export const pairVerdictSchema = z.object({ items: z.array(z.object({
  item: z.number().int().min(1).max(5), result: z.enum(["yes", "no", "na"]),
  gap: z.string().trim().min(1).max(200).optional(), basis: z.string().trim().min(1).max(500).optional(),
  severity: z.enum(["must", "minor"]).optional(),
})).length(5) }).refine(v => new Set(v.items.map(i => i.item)).size === 5 &&
  v.items.every(i => i.result !== "no" || (i.gap && i.basis && i.severity)),
{ message: "清单 1–5 各交一次；每个否都要写 gap、basis、severity" });
export type PairVerdict = z.infer<typeof pairVerdictSchema>;
export type PairCheck = { id: string; at: string; run_id: string; check_run_id: string; conversation_id: string;
  item: number; result: "yes" | "no" | "na"; gap: string; basis: string; severity: "must" | "minor" | null;
  state: "delivered" | "late" | "dropped" | "passed"; delivered_at: string | null; changed: number | null };
export const pairChecks = (app: App, runId: string) => all<PairCheck>(app.db,
  "select * from pair_checks where run_id=? order by item limit 5", runId);
export async function addPairVerdict(app: App, rec: PairRecord, checkRunId: string, verdict: PairVerdict) {
  if (rec.closed) throw new HttpError(409, "这一轮检查已结束");
  await tx(app.db, async () => {
    if (await one(app.db, "select 1 from pair_checks where check_run_id=? limit 1", checkRunId)) throw new HttpError(409, "本轮已交清单");
    for (const i of verdict.items) await run(app.db,
      "insert into pair_checks(id,at,run_id,check_run_id,conversation_id,item,result,gap,basis,severity,state) values(?,?,?,?,?,?,?,?,?,?,?)",
      newId("pc"), now(), rec.runId, checkRunId, rec.conversationId, i.item, i.result,
      i.result === "no" ? i.gap! : "", i.result === "no" ? i.basis! : "", i.result === "no" ? i.severity! : null,
      i.result === "no" ? "late" : "passed");
  });
  return verdict.items.some(i => i.result === "no") ? "已记下缺口，由宿主合并送入一次补答。" : "通过。";
}
export async function checkSummary(app: App, runId: string) {
  const rows = await pairChecks(app, runId), gaps = rows.filter(r => r.result === "no");
  return { checked: rows.length === 5, gaps: gaps.length, must: gaps.filter(r => r.severity === "must").length,
    checkChanged: gaps.some(r => r.changed === 1), checkRevised: gaps.some(r => r.changed !== null),
    items: rows.map(r => ({ item: r.item, result: r.result, gap: r.gap, basis: r.basis, severity: r.severity, state: r.state })) };
}
export async function deliverCheckGaps(app: App, runId: string) {
  const gaps = (await pairChecks(app, runId)).filter(r => r.result === "no");
  await run(app.db, "update pair_checks set state='delivered',delivered_at=? where run_id=? and result='no' and state='late'", now(), runId);
  return gaps;
}
export async function prunePairChecks(app: App, at = Date.now()) {
  return Number((await run(app.db, "delete from pair_checks where id in (select id from pair_checks where at<? order by at limit 2000)",
    new Date(at - 90 * 86400_000).toISOString())).changes);
}
