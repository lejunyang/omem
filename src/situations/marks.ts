import { z } from "zod";
import type { App } from "../core/app.ts";
import { all, one, run } from "../core/db.ts";
import { OWNER } from "../core/users.ts";
import { HttpError } from "../core/util.ts";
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
  const helped = one<{ id: string; started_at: string; scene: string }>(app.db, "select id,started_at,scene from situation_escalations where instance_id=? and status='succeeded' and exists(select 1 from json_each(responders) where json_extract(value,'$.id')=? or json_extract(value,'$.name')=?) order by started_at desc limit 1", i.id, person.id, person.name);
  if (helped && !one(app.db, "select 1 from situation_marks where instance_id=? and kind='escalation' and json_extract(data,'$.escalationId')=? and json_extract(data,'$.status')='responded' limit 1", i.id, helped.id)) {
    const scene = JSON.parse(helped.scene);
    recordSituationMark(app, i, "escalation", { escalationId: helped.id, scene: scene.scene, reason: scene.reason, role: scene.role, status: "responded", person, elapsedMs: at - Date.parse(helped.started_at) }, null, at);
  }
  if (owner || helped) recordSituationMark(app, i, "first-response", { person, elapsedMs: at - Date.parse(i.startedAt) }, null, at);
}

export function shadowReviewMaterial(app: App, i: SituationInstance) {
  const shadows = all<{ seq: number; at: string; data: string; run_id: string | null }>(app.db, "select seq,at,data,run_id from situation_marks where instance_id=? and kind='shadow' order by seq limit 1000", i.id);
  if (!shadows.length) return "";
  const human = i.chatId ? all<{ sender_name: string; content: string; create_ms: number }>(app.db, "select sender_name,content,create_ms from lark_messages where chat_id=? and sender_kind in ('owner','user') and create_ms>=? order by create_ms limit 1000", i.chatId, Date.parse(shadows[0].at)) : [];
  return `## 影子回复复查\n逐条用 mark_situation(kind=shadow-verdict, shadow=编号, verdict=correct/wrong/should-not-answer, evidence=依据) 判答对、答错或不该答。\n${shadows.map(s => `- 影子 ${s.seq}（${s.at}，运行 ${s.run_id}）：${s.data}`).join("\n")}\n\n群里真人后来的答复（材料）：\n${human.map(m => `- ${new Date(m.create_ms).toISOString()} ${m.sender_name}：${m.content}`).join("\n")}`;
}
