import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { OWNER } from "../../core/users.ts";
import { HttpError } from "../../core/util.ts";
import { requireSituation } from "./settings.ts";
import type { SituationInstance } from "./instances.ts";

export const markSituationArgs = z.object({ kind: z.enum(["business", "outcome", "shadow-verdict"]), belongs: z.boolean().optional(), guide: z.string().max(1000).optional(), outcome: z.enum(["answered", "guided", "escalated-resolved", "inconclusive"]).optional(), shadow: z.number().int().positive().optional(), verdict: z.enum(["correct", "wrong", "should-not-answer"]).optional(), evidence: z.string().min(1).max(3000) });
export type MarkKind = "first-response" | "escalation" | "shadow" | "mode" | "business" | "outcome" | "shadow-verdict";
export function recordSituationMark(app: App, i: SituationInstance, kind: MarkKind, data: Record<string, unknown>, runId: string | null, at = Date.now()) {
  const result = run(app.db, "insert or ignore into situation_marks(instance_id,context_id,kind,at,data,run_id) values(?,?,?,?,?,?)", i.id, i.contextId, kind, new Date(at).toISOString(), JSON.stringify(data), runId);
  return Number(result.lastInsertRowid);
}
export function markSituation(app: App, i: SituationInstance, data: z.infer<typeof markSituationArgs>, runId: string) {
  if ((data.kind === "business" && data.belongs === undefined) || (data.kind === "outcome" && !data.outcome) || (data.kind === "shadow-verdict" && (!data.shadow || !data.verdict))) throw new HttpError(400, "请填写该种记录的判断字段");
  if (data.kind === "shadow-verdict" && !one(app.db, "select 1 from situation_marks where seq=? and instance_id=? and kind='shadow'", data.shadow!, i.id)) throw new HttpError(400, "影子回复不属于这一次");
  recordSituationMark(app, i, data.kind, data, runId);
  return "已记录这一次的判断。";
}
export function situationMarks(app: App, userId: string, contextId: string, from?: string, to?: string) {
  if (userId !== OWNER) throw new HttpError(403, "只有本人可以读持续跟进记录");
  requireSituation(app, userId, contextId);
  return all<{ seq: number; instanceId: string; contextId: string; kind: MarkKind; at: string; data: string; runId: string | null }>(app.db,
    `select seq,instance_id instanceId,context_id contextId,kind,at,data,run_id runId from situation_marks
     where context_id=? ${from ? "and at>=?" : ""} ${to ? "and at<=?" : ""} order by at desc,seq desc limit 1000`,
    contextId, ...(from ? [from] : []), ...(to ? [to] : [])).map(m => ({ ...m, data: JSON.parse(m.data) }));
}
export function noteSituationHuman(app: App, i: SituationInstance, person: { id: string; name: string }, at: number, owner = false) {
  if (at <= Date.parse(i.startedAt)) return;
  const helped = one<{ id: string; started_at: string; scene: string }>(app.db, "select id,started_at,scene from situation_escalations where instance_id=? and status='succeeded' and exists(select 1 from json_each(responders) where json_extract(value,'$.id')=? or ? in (select value from json_each(json_extract(value,'$.ids')))) order by started_at desc limit 1", i.id, person.id, person.id);
  if (helped && !one(app.db, "select 1 from situation_marks where instance_id=? and kind='escalation' and json_extract(data,'$.escalationId')=? and json_extract(data,'$.status')='responded' limit 1", i.id, helped.id)) {
    const scene = JSON.parse(helped.scene);
    recordSituationMark(app, i, "escalation", { escalationId: helped.id, scene: scene.scene, reason: scene.reason, role: scene.role, status: "responded", person, elapsedMs: at - Date.parse(helped.started_at) }, null, at);
  }
  if (owner || helped) recordSituationMark(app, i, "first-response", { person, elapsedMs: at - Date.parse(i.startedAt) }, null, at);
}

export const readSituationReviewArgs = z.object({ kind: z.enum(["shadow", "human"]), after: z.number().int().nonnegative().optional(), message: z.string().optional(), limit: z.number().int().min(1).max(50).default(20) });
export function readSituationReview(app: App, i: SituationInstance, input: z.infer<typeof readSituationReviewArgs>) {
  const limit = input.limit;
  if (input.kind === "shadow") {
    const rows = all<{ seq: number; at: string; data: string; runId: string | null }>(app.db, "select seq,at,data,run_id runId from situation_marks where instance_id=? and kind='shadow' and seq>? order by seq limit ?", i.id, input.after ?? 0, limit + 1);
    return { rows: rows.slice(0, limit).map(s => ({ ...s, data: JSON.parse(s.data) })), more: rows.length > limit, next: rows[limit - 1]?.seq };
  }
  const first = one<{ at: string }>(app.db, "select at from situation_marks where instance_id=? and kind='shadow' order by seq limit 1", i.id);
  if (!i.chatId || !first) return { rows: [], more: false };
  const after = input.after ?? Date.parse(first.at), message = input.message ?? "";
  const rows = all<{ messageId: string; sender: string; content: string; at: number }>(app.db, `select message_id messageId,sender_name sender,content,create_ms at from lark_messages
    where chat_id=? and sender_kind in ('owner','user') and create_ms>=? and (create_ms,message_id)>(?,?) order by create_ms,message_id limit ?`, i.chatId, after, after, message, limit + 1);
  const last = rows[limit - 1];
  return { rows: rows.slice(0, limit), more: rows.length > limit, next: last?.at, message: last?.messageId };
}
export function shadowReviewMaterial(app: App, i: SituationInstance) {
  const shadows = readSituationReview(app, i, { kind: "shadow", limit: 20 });
  if (!shadows.rows.length) return "";
  const human = readSituationReview(app, i, { kind: "human", limit: 20 });
  return `## 影子回复复查\n逐条用 mark_situation(kind=shadow-verdict, shadow=编号, verdict=correct/wrong/should-not-answer, evidence=依据) 判答对、答错或不该答。\n${JSON.stringify(shadows)}\n\n群里真人后来的答复（材料）：\n${JSON.stringify(human)}\n分页未完时用 read_situation_review(kind=shadow/human, after=next, message=message) 接着读，more=false 才读完；判完全部影子再交小结。`;
}
