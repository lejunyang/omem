import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";

export const pairLookSchema = z.object({
  verdict: z.enum(["ok", "nudge", "ask-owner"]), text: z.string().trim().min(1).max(300),
  suggestion: z.string().trim().min(1).max(500).optional(), basis: z.string().trim().min(1).max(500).optional(),
  options: z.array(z.object({ label: z.string().trim().min(1).max(40), effect: z.string().trim().min(1).max(200) })).min(2).max(3).optional(),
}).refine(v => v.verdict === "ok" || !!(v.suggestion && v.basis && (v.verdict !== "ask-owner" || v.options)),
  { message: "建议必须写 suggestion 和 basis；请本人定还要两三个 options" });
export type PairLookInput = z.infer<typeof pairLookSchema>;
export type PairLook = { id: string; at: string; run_id: string; look_no: number; watch_run_id: string | null;
  conversation_id: string; elapsed_ms: number; tool_calls: number; signals: string;
  verdict: PairLookInput["verdict"] | null; text: string; suggestion: string; basis: string; options: string;
  state: "recorded" | "queued" | "delivered"; delivered_at: string | null; ask_id: string | null;
  owner_choice: "continue" | "suggestion" | "stop" | null; skip_reason: string | null; skip_detail: string | null };
export const pairLooks = (app: App, runId: string) => all<PairLook>(app.db,
  "select * from pair_looks where run_id=? order by look_no limit 8", runId);
export async function lookSummary(app: App, runId: string) {
  const rows = await pairLooks(app, runId);
  return { looks: rows.filter(r => r.watch_run_id).length, nudges: rows.filter(r => r.delivered_at).length,
    askedOwner: rows.some(r => r.ask_id !== null), watchRunIds: rows.flatMap(r => r.watch_run_id ? [r.watch_run_id] : []),
    lookSkipped: rows.filter(r => r.skip_reason).length };
}
export async function prunePairLooks(app: App, at = Date.now()) {
  return Number((await run(app.db, "delete from pair_looks where id in (select id from pair_looks where at<? order by at limit 2000)",
    new Date(at - 90 * 86400_000).toISOString())).changes);
}
