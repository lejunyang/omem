import { heldMessage } from "../../kernel/base/message-origins.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { readerChats } from "../../kernel/identity/chat-readers.ts";
import { isToolOwner } from "../../kernel/identity/tools.ts";
import { HttpError } from "../../core/util.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { requireSituation } from "./settings.ts";
import type { SituationInstance } from "./instances.ts";

export const markSituationArgs = z.object({ kind: z.enum(["business", "outcome", "shadow-verdict"]), belongs: z.boolean().optional(), guide: z.string().max(1000).optional(), outcome: z.enum(["answered", "guided", "escalated-resolved", "inconclusive"]).optional(), shadow: z.number().int().positive().optional(), verdict: z.enum(["correct", "wrong", "should-not-answer"]).optional(), evidence: z.string().min(1).max(3000) });
export type MarkKind = "first-response" | "escalation" | "shadow" | "mode" | "business" | "outcome" | "shadow-verdict" | "owner-relay" | "owner-relay-reset" | "handover";
export async function recordSituationMark(app: App, i: SituationInstance, kind: MarkKind, data: Record<string, unknown>, runId: string | null, at = Date.now()) {
  const result = await run(app.db, "insert or ignore into situation_marks(instance_id,context_id,kind,at,data,run_id) values(?,?,?,?,?,?)", i.id, i.contextId, kind, new Date(at).toISOString(), JSON.stringify(data), runId);
  return Number(result.lastInsertRowid);
}
export async function markSituation(app: App, i: SituationInstance, data: z.infer<typeof markSituationArgs>, runId: string) {
  if ((data.kind === "business" && data.belongs === undefined) || (data.kind === "outcome" && !data.outcome) || (data.kind === "shadow-verdict" && (!data.shadow || !data.verdict))) throw new HttpError(400, "请填写该种记录的判断字段");
  if (data.kind === "shadow-verdict" && !await one(app.db, "select 1 from situation_marks where seq=? and instance_id=? and kind='shadow'", data.shadow!, i.id)) throw new HttpError(400, "这条未发送的回复不属于这一次");
  await recordSituationMark(app, i, data.kind, data, runId);
  return "已记录这一次的判断。";
}
const RELAY_PAUSE = 24 * 60 * 60_000;

/** Only count a completed turn entirely caused by unlinked owner messages. A correction in
 * the same run replaces its earlier mark. Old runs lack the local flag but already record
 * situationOwnerMoves. Only the speculative route can ever be suspended. */
export async function ownerRelayLimit(app: App, i: SituationInstance, at = Date.now()) {
  if (!moduleEnabled("situations") || i.status !== "active" || i.closingRun) return null;
  const after = (await one<{ seq: number }>(app.db,
    "select seq from situation_marks where instance_id=? and kind='owner-relay-reset' order by seq desc limit 1", i.id))?.seq ?? 0;
  const rows = await all<{ seq: number; at: string; run: string; data: string }>(app.db,
    `select s.seq,s.at,s.run_id run,s.data from situation_marks s join runs r on r.id=s.run_id
     where s.instance_id=? and s.kind='business' and s.seq>? and s.at>? and r.lane=? and r.status='done'
     order by s.seq desc`, i.id, after, new Date(at - 2 * RELAY_PAUSE).toISOString(), i.conversationId);
  if (rows.length < 2) return null;
  const eligible = new Map<string, boolean>();
  for (const m of await all<{ run: string; meta: string }>(app.db,
    "select run_id run,meta from messages where conversation_id=? and role='user' and run_id is not null", i.conversationId)) {
    const meta = JSON.parse(m.meta);
    eligible.set(m.run, eligible.get(m.run) !== false && meta.situationOwnerMoves === true && !meta.situationOwnerLocal);
  }
  const marks = [];
  for (const m of rows) {
    if (!eligible.get(m.run)) continue;
    eligible.delete(m.run);
    if (JSON.parse(m.data).belongs !== false) break;
    marks.push(m);
    if (marks.length === 2) {
      if (Date.parse(marks[0].at) - Date.parse(marks[1].at) >= RELAY_PAUSE) return null;
      const until = Math.min(Date.parse(marks[0].at) + RELAY_PAUSE, Date.parse(i.windowUntil), i.quietUntil ? Date.parse(i.quietUntil) : Infinity);
      return until > at ? { until: new Date(until).toISOString(), marks: marks.map(x => x.seq),
        reason: "你在别处的发言连续两次被判为无关，暂时只看你在关联群和会话里的发言。" } : null;
    }
  }
  return null;
}

export async function noteOwnerRelayLimit(app: App, i: SituationInstance, limit: NonNullable<Awaited<ReturnType<typeof ownerRelayLimit>>>) {
  const previous = await one<{ data: string }>(app.db,
    "select data from situation_marks where instance_id=? and kind='owner-relay' order by seq desc limit 1", i.id);
  if (!previous || JSON.parse(previous.data).marks[0] !== limit.marks[0]) await recordSituationMark(app, i, "owner-relay", limit, null);
}

export async function situationMarks(app: App, userId: string, contextId: string, from?: string, to?: string) {
  await requireSituation(app, userId, contextId);
  return (await all<{ seq: number; instanceId: string; contextId: string; kind: MarkKind; at: string; data: string; runId: string | null }>(app.db,
    `select seq,instance_id instanceId,context_id contextId,kind,at,data,run_id runId from situation_marks
     where context_id=? ${from ? "and at>=?" : ""} ${to ? "and at<=?" : ""} order by at desc,seq desc limit 1000`,
    contextId, ...(from ? [from] : []), ...(to ? [to] : []))).map(m => ({ ...m, data: JSON.parse(m.data) }));
}
export async function noteSituationHuman(app: App, i: SituationInstance, person: { id: string; name: string }, at: number, owner = false) {
  if (at <= Date.parse(i.startedAt)) return;
  await withinTx(app.db, async () => {
    const helped = await one<{ id: string; started_at: string; scene: string }>(app.db, "select id,started_at,scene from situation_escalations where instance_id=? and status='succeeded' and exists(select 1 from json_each(responders) where json_extract(value,'$.id')=? or ? in (select value from json_each(json_extract(value,'$.ids')))) order by started_at desc limit 1", i.id, person.id, person.id);
    if (helped && !await one(app.db, "select 1 from situation_marks where instance_id=? and kind='escalation' and json_extract(data,'$.escalationId')=? and json_extract(data,'$.status')='responded' limit 1", i.id, helped.id)) {
      const scene = JSON.parse(helped.scene);
      await recordSituationMark(app, i, "escalation", { escalationId: helped.id, scene: scene.scene, reason: scene.reason, role: scene.role, status: "responded", person, elapsedMs: at - Date.parse(helped.started_at) }, null, at);
    }
    if (owner || helped) await recordSituationMark(app, i, "first-response", { person, elapsedMs: at - Date.parse(i.startedAt) }, null, at);
  });
}

export const readSituationReviewArgs = z.object({ kind: z.enum(["shadow", "human"]), after: z.number().int().nonnegative().optional(), message: z.string().optional(), limit: z.number().int().min(1).max(50).default(20) });
export async function readSituationReview(app: App, i: SituationInstance, input: z.infer<typeof readSituationReviewArgs>) {
  const limit = input.limit;
  if (input.kind === "shadow") {
    const rows = await all<{ seq: number; at: string; data: string; runId: string | null }>(app.db, "select seq,at,data,run_id runId from situation_marks where instance_id=? and kind='shadow' and seq>? order by seq limit ?", i.id, input.after ?? 0, limit + 1);
    return { rows: rows.slice(0, limit).map(s => ({ ...s, data: JSON.parse(s.data) })), more: rows.length > limit, next: rows[limit - 1]?.seq };
  }
  const first = await one<{ at: string }>(app.db, "select at from situation_marks where instance_id=? and kind='shadow' order by seq limit 1", i.id);
  if (!i.chatId || !first) return { rows: [], more: false };
  const since = isToolOwner(i.userId) ? null : (await readerChats(app, i.userId, { fresh: true })).get(i.chatId);
  if (since === undefined) throw new HttpError(403, "已不能读取这次跟进的群消息");
  const after = Math.max(input.after ?? Date.parse(first.at), since ?? 0), message = input.message ?? "";
  const rows = await all<{ messageId: string; sender: string; content: string; at: number }>(app.db, `select message_id messageId,sender_name sender,content,create_ms at from lark_messages
    where chat_id=? and sender_kind in ('owner','user') and create_ms>=? and (create_ms,message_id)>(?,?) and ${heldMessage("lark_messages")} order by create_ms,message_id limit ?`, i.chatId, after, after, message, limit + 1);
  const last = rows[limit - 1];
  return { rows: rows.slice(0, limit), more: rows.length > limit, next: last?.at, message: last?.messageId };
}
export async function shadowReviewMaterial(app: App, i: SituationInstance) {
  const shadows = await readSituationReview(app, i, { kind: "shadow", limit: 20 });
  if (!shadows.rows.length) return "";
  const human = await readSituationReview(app, i, { kind: "human", limit: 20 });
  return `## 复查“只记不发”时写的回复\n逐条用 mark_situation(kind=shadow-verdict, shadow=编号, verdict=correct/wrong/should-not-answer, evidence=依据) 判答对、答错或不该答。\n${JSON.stringify(shadows)}\n\n群里真人后来的答复（材料）：\n${JSON.stringify(human)}\n分页未完时用 read_situation_review(kind=shadow/human, after=next, message=message) 接着读，more=false 才读完；逐条判完所有回复再交小结。`;
}
