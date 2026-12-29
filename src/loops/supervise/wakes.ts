import { seqFilter, seqFind, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { can, isOwner } from "../../kernel/identity/permissions.ts";
import { all, one, run as exec, withinTx, dbAfter } from "../../core/db.ts";
import { activeUser, canWrite, findUser, OWNER, personalSpaceId, turnSpaceFor } from "../../core/users.ts";
import { HttpError, now, sameJson, truncate, localStamp } from "../../core/util.ts";
import { addMessage, findThread, guestSender, messagesById } from "../../kernel/agent/session/threads.ts";
import { bindFollowUp, deliverFollowUp } from "../../kernel/agent/command-gate/follow-up.ts";
import { homeFor } from "../../kernel/agent/host/home.ts";
import { inheritedDocTemplate, inheritedTemplate } from "../../kernel/agent/answer/runs.ts";
import { cancelRun, createRun, getRun, queuedInLane, registerHandler, ResumeRunAt, runUser, setRunOutput, updateQueuedRun, type Run } from "../../kernel/agent/run/runs.ts";
import { keepCheck } from "./script-checks.ts";
import type { OnScript } from "./script-judge.ts";
import { changeScriptWake, checkScript, planScriptWake, scriptDetail, scriptView } from "./script-wake.ts";

/**
 * Wake-ups an agent sets for itself or for another agent: "look again in 20 minutes", "when someone
 * in this chat mentions the release, pick this up". A timed wake is a queued run (kind "wake") that
 * waits for its time; one on a script goes back to the queue after every check that found nothing, or
 * after every check when it is to go on (script-wake.ts); an event wake is a temporary rule (rules.temporary) whose only action is to
 * wake. Either way, waking means: the conversation's agent gets a turn with the note (its own
 * session continues), or an agent profile gets a run with the note as its task.
 */
export type WakeTarget = { conversationId?: string; spec?: string; resumeRunId?: string };
export type WakeInput = {
  /** A scheduled command approval and the turn handling its decision must stay apart from other messages. */
  approvalId?: string; separate?: boolean;
  note: string; target: WakeTarget; setBy: { runId: string | null; agent: string; userId?: string }; setAt: string; skipIfOwnerSpoke?: boolean; onRunEnd?: { runId: string; purpose: string; expiresAt: string };
  /** A run_agent report handed back to the conversation's assistant (returnChildReport): skipped when the turn that handed it out read it. */
  childReport?: { runId: string; parentId: string | null; agent?: string; head?: string; report?: string };
  /** Wakes only when a saved script's output says so (script-wake.ts). */
  onScript?: OnScript;
};

export const MAX_PENDING = 5;
export const MAX_DAYS = 7;

/** "20m", "2h", "1d", an ISO time; must be between a minute and MAX_DAYS away. */
export function wakeTime(when: string, from = Date.now()) {
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|min|h|d)$/i.exec(when.trim());
  const t = m ? from + Number(m[1]) * { s: 1000, m: 60_000, min: 60_000, h: 3600_000, d: 86400_000 }[m[2].toLowerCase() as "s"] : Date.parse(when);
  if (Number.isNaN(t)) throw new HttpError(400, `看不懂时间：${when}（用 20m、2h、1d 或带时区的 ISO 时间）`);
  if (t < from + 55_000) throw new HttpError(400, "至少一分钟以后");
  if (t > from + MAX_DAYS * 86400_000) throw new HttpError(400, `最多 ${MAX_DAYS} 天以后；更久的事建提醒事项（upsert_item 的 remind_at）`);
  return new Date(t).toISOString();
}

// A rule may be working for someone other than its original caller. Resolve this when
// scheduling, while that choice is still live. Older wake-ups have only a run id.
const setter = async (app: App, by: WakeInput["setBy"]) => by.userId ?? await runUser(app, by.runId);
/** Within one person's wake-ups, count by conversation or by profile. */
const ownerKey = (t: WakeTarget, setBy: WakeInput["setBy"]) => t.conversationId ?? `${t.spec ?? setBy.agent}`;

export type PendingWake = { id: string; kind: "timed" | "event" | "script"; note: string; at: string | null; expiresAt: string | null; target: WakeTarget; setBy: WakeInput["setBy"]; detail: string; script?: Awaited<ReturnType<typeof scriptView>> };

export async function pendingWakes(app: App, opts: { userId?: string; conversationId?: string; spec?: string } = {}): Promise<PendingWake[]> {
  const queued = await all<{ id: string; user_id: string | null; input: string; output: string | null; not_before: string | null }>(app.db, "select id, user_id, input, output, not_before from runs where kind = 'wake' and (status = 'queued' or status = 'running' and json_extract(input,'$.onScript') is not null) and json_extract(input,'$.supervisorTimer') is null order by not_before, rowid");
  const timed = await seqMap(await seqFilter(queued, async r => opts.userId === undefined || (r.user_id ?? await runUser(app, r.id)) === opts.userId), async (r) => {
    const w = JSON.parse(r.input) as WakeInput;
    if (w.onScript) {
      const script = await scriptView(app, { id: r.id, input: w, output: JSON.parse(r.output ?? "{}") });
      return { id: r.id, kind: "script" as const, note: w.note, at: r.not_before, expiresAt: w.onScript.until, target: w.target, setBy: w.setBy, detail: scriptDetail(script, app.config.timezone), script };
    }
    return w.onRunEnd
      ? { id: r.id, kind: "event" as const, note: w.note, at: null, expiresAt: w.onRunEnd.expiresAt, target: w.target, setBy: w.setBy, detail: `编码轮次 ${w.onRunEnd.runId} 结束` }
      : { id: r.id, kind: "timed" as const, note: w.note, at: r.not_before, expiresAt: null, target: w.target, setBy: w.setBy, detail: r.not_before ? `${localStamp(r.not_before, app.config.timezone)} 唤醒` : "等待唤醒" };
  });
  const events = (await all<{ id: string; description: string; temporary: string; actions: string }>(app.db, "select id, description, temporary, actions from rules where temporary is not null and enabled = 1 order by created_at")).map((r) => {
    const t = JSON.parse(r.temporary) as { expiresAt: string; setBy: WakeInput["setBy"]; watch: string };
    const a = (JSON.parse(r.actions) as { type: string; target?: WakeTarget; note?: string }[]).find((x) => x.type === "wake");
    return { id: r.id, kind: "event" as const, note: a?.note ?? r.description, at: null, expiresAt: t.expiresAt, target: a?.target ?? {}, setBy: t.setBy, detail: t.watch };
  });
  const visible = opts.userId === undefined ? events : await seqFilter(events, async w => await setter(app, w.setBy) === opts.userId);
  return [...timed, ...visible].filter((w) => (!opts.conversationId || w.target.conversationId === opts.conversationId) && (!opts.spec || w.target.spec === opts.spec));
}

export async function checkPending(app: App, target: WakeTarget, setBy: WakeInput["setBy"]) {
  const key = ownerKey(target, setBy);
  const n = (await pendingWakes(app, { userId: await setter(app, setBy) })).filter((w) => ownerKey(w.target, w.setBy) === key).length;
  if (n >= MAX_PENDING) throw new HttpError(400, `已经有 ${n} 个没触发的唤醒了（上限 ${MAX_PENDING}）：先用 cancel_wake 取消不需要的`);
}

export async function scheduleWake(app: App, input: Omit<WakeInput, "setAt"> & { at: string }): Promise<Run & { approval?: { at: string; note: string } }> {
  await checkPending(app, input.target, input.setBy);
  const userId = await setter(app, input.setBy);
  const schedule = async (at = input.at) => {
    const w: WakeInput = { note: input.note, target: input.target, setBy: input.setBy, setAt: now(),
      ...(input.skipIfOwnerSpoke ? { skipIfOwnerSpoke: true } : {}), ...(input.approvalId && { approvalId: input.approvalId, separate: true }) };
    return createRun(app, { kind: "wake", userId, title: truncate(`唤醒：${input.note.replace(/\s+/g, " ")}`, 80), input: w, notBefore: at, parentId: input.setBy.runId });
  };
  const { approvalId, target, setBy, at } = input;
  if (!approvalId) return schedule();
  if (!setBy.runId || !target.conversationId || target.spec || input.skipIfOwnerSpoke) throw new HttpError(400, "审批只能绑定本会话的定时唤醒");
  return bindFollowUp(app, { approvalId, userId, runId: setBy.runId, conversationId: target.conversationId, at }, schedule);
}

/** Wake when a saved script's output meets a condition: checked by the host, without a model, until then. */
export async function scheduleScriptWake(app: App, input: Omit<WakeInput, "setAt" | "onScript"> & { onScript: OnScript }) {
  await checkPending(app, input.target, input.setBy);
  const { onScript, ...rest } = input;
  return planScriptWake(app, onScript, { input: { ...rest, setAt: now() }, userId: await setter(app, input.setBy), parentId: input.setBy.runId, title: `唤醒：${input.note.replace(/\s+/g, " ")}` });
}

/** The wake that already runs this script with these arguments for the same conversation or profile, one that goes on after waking first. */
export async function sameScriptWake(app: App, to: Pick<WakeInput, "target" | "setBy">, script: string, args: OnScript["args"]): Promise<{ run: Run; at: string } | undefined> {
  const key = ownerKey(to.target, to.setBy);
  const [w] = (await pendingWakes(app, { userId: await setter(app, to.setBy) }))
    .filter((x) => x.script?.name === script && sameJson(x.script.args, args) && ownerKey(x.target, x.setBy) === key)
    .sort((a, b) => Number(!!b.script!.keep) - Number(!!a.script!.keep));
  return w && { run: await getRun(app, w.id), at: w.at! };
}
/** Set it again: that one goes on, under the new words. */
export async function resetScriptWake(app: App, job: { run: Run; at: string }, input: Omit<WakeInput, "setAt" | "onScript"> & { onScript: OnScript }) {
  const { onScript, ...rest } = input;
  return changeScriptWake(app, job.run, job.at, onScript, { input: { ...rest, setAt: now() }, title: `唤醒：${input.note.replace(/\s+/g, " ")}` });
}

export async function scheduleRoundWake(app: App, input: Omit<WakeInput, "setAt" | "onRunEnd">, runId: string, purpose?: string) {
  return withinTx(app.db, async () => {
    const code = await getRun(app, runId);
    if (code.kind !== "code") throw new HttpError(400, "on_run_end.run_id 要写这一次编码轮次的运行 id，不写交办会话 id");
    const key = (purpose ?? input.note).trim().replace(/\s+/g, " ");
    if (!key) throw new HttpError(400, "要写清醒来后做什么");
    const userId = await setter(app, input.setBy);
    const existing = await seqFind(await all<{ id: string }>(app.db, `select id from runs where kind = 'wake' and status = 'queued'
      and json_extract(input, '$.onRunEnd.runId') = ? and json_extract(input, '$.onRunEnd.purpose') = ?
      and coalesce(json_extract(input, '$.target.conversationId'), '') = ? and coalesce(json_extract(input, '$.target.spec'), '') = ?
      and json_extract(input, '$.onRunEnd.expiresAt') > ?`, runId, key, input.target.conversationId ?? "", input.target.spec ?? "", now()), async r => await runUser(app, r.id) === userId);
    if (existing) return { id: existing.id, existing: true };
    await checkPending(app, input.target, input.setBy);
    const w: WakeInput = { ...input, setAt: now(), onRunEnd: { runId, purpose: key, expiresAt: new Date(Date.now() + MAX_DAYS * 86400_000).toISOString() } };
    const r = await createRun(app, { kind: "wake", userId, title: truncate(`唤醒：${input.note.replace(/\s+/g, " ")}`, 80), input: w, parentId: input.setBy.runId });
    return { id: r.id, existing: false };
  });
}

export async function cancelWake(app: App, id: string, userId: string) {
  if (!await isOwner(app, userId) && !(await pendingWakes(app, { userId })).some(w => w.id === id)) throw new HttpError(404, "没有这个唤醒");
  if (id.startsWith("rule")) {
    const r = await one<{ temporary: string | null }>(app.db, "select temporary from rules where id = ?", id);
    if (!r?.temporary) throw new HttpError(404, "没有这个唤醒");
    await (await import("../rules/store.ts")).deleteRule(app, id);
    return;
  }
  const r = await getRun(app, id);
  if (r.kind !== "wake" || r.input.supervisorTimer) throw new HttpError(404, "没有这个唤醒");
  if (r.status === "queued" || r.status === "running" && r.input.onScript) await cancelRun(app, id);
}

async function userSpokeSince(app: App, conversationId: string, since: string, userId: string) {
  // User messages carry their sender in meta, except the original instance user's messages.
  return !!await one(app.db, `select 1 from messages where conversation_id=? and role='user' and created_at>?
    and json_extract(meta, '$.speaker') is null and json_extract(meta, '$.asker') is null
    and coalesce(json_extract(meta, '$.userId'), ?) = ? limit 1`, conversationId, since, OWNER, userId);
}

/**
 * Wake now. In a conversation: a note in it and a turn for its agent (merged into a turn already
 * waiting there). An agent profile: a run with the note as its task, continuing its session when
 * it set the wake for itself, reporting to the conversation it was set from.
 */
export async function fireWake(app: App, w: WakeInput, trigger?: string): Promise<{ runId?: string; skipped?: string }> {
  return deliverWake(app, w, await setter(app, w.setBy), trigger);
}

const situationOf = async (app: App, w: WakeInput) => w.target.conversationId ? await one<{ status: string; window_until: string; closing_run: string | null }>(app.db, "select status,window_until,closing_run from situation_instances where conversation_id=?", w.target.conversationId) : undefined;
/** Where it wakes. Set where the work was then; the owner may have carried it on elsewhere since (agents/home.ts). */
const targetOf = async (app: App, w: WakeInput): Promise<WakeTarget> => !w.onScript?.temporary && w.target.conversationId && !await situationOf(app, w) ? { ...w.target, conversationId: await homeFor(app, w.setBy.runId, w.target.conversationId, w.setAt) } : w.target;
/** Nobody is left to wake, whatever happens next: a wake that keeps checking stops here too. */
async function wakeOver(app: App, w: WakeInput, userId: string): Promise<string | null> {
  if (!activeUser(await findUser(app, userId))) return "设定唤醒的用户已停用";
  if (w.onScript?.temporary) {
    const thread = w.target.conversationId && await findThread(app, w.target.conversationId);
    if (!thread || thread.userId !== userId || thread.status !== "active" || w.target.spec) return "临时观测的原会话已不可用";
  }
  const situation = await situationOf(app, w);
  if (situation && (situation.status !== "active" || situation.closing_run || situation.window_until <= now())) return "这一次跟进的窗口已结束";
  const { conversationId } = await targetOf(app, w);
  return conversationId && !await findThread(app, conversationId) ? "会话已不存在" : null;
}

/** `material`: what the agent gets besides its note (a script's output), as material and not as instructions. */
async function deliverWake(app: App, w: WakeInput, userId: string, trigger?: string, material?: string): Promise<{ runId?: string; skipped?: string }> {
  const over = await wakeOver(app, w, userId);
  if (over) return { skipped: over };
  const target = await targetOf(app, w);
  const thread = target.conversationId ? await findThread(app, target.conversationId) : null;
  if (thread?.channel === "web" && thread.userId !== userId && !await canWrite(app, userId, thread.spaceId)) return { skipped: "已无权在这个会话中发消息" };
  if (thread && w.skipIfOwnerSpoke && await userSpokeSince(app, thread.id, w.setAt, userId)) return { skipped: "本人之后已经说过话" };
  const stamp = (iso: string) => new Date(iso).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const body = w.childReport ? w.note : `${w.setBy.agent} 在 ${stamp(w.setAt)} 设的唤醒，现在（${stamp(now())}）到了${trigger ? `；触发它的事件：${trigger}` : ""}。备注：${w.note}${material ? `\n\n${material}` : ""}`;
  if (!target.spec) {
    if (!thread) return { skipped: "会话已不存在" };
    const conversationId = thread.id;
    const handed = w.childReport?.report !== undefined ? w.childReport : null;
    const messageId = handed
      ? await addMessage(app, conversationId, "assistant", handed.report!, null, { userId, wake: { note: handed.head ?? "", setAt: w.setAt, trigger: trigger ?? null, report: { agent: handed.agent ?? w.setBy.agent, runId: handed.runId } }, record: true })
      : await addMessage(app, conversationId, "assistant", body, null, { userId, wake: { note: w.note, setAt: w.setAt, trigger: trigger ?? null }, record: true });
    // A turn still running there takes the note at once when its agent takes words mid-turn, else at
    // its next tool call (steer.ts); the queued turn is only for when it ends first.
    const steer = () => void import("../../kernel/agent/session/sessions.ts").then((m) => dbAfter(() => m.steerLiveTurn(app, conversationId))).catch((e) => console.warn("[omem] 唤醒交给进行中的一轮失败：", (e as Error).message));
    const waiting = await queuedInLane(app, conversationId, "ask");
    const spaceId = await turnSpaceFor(app, userId, thread.spaceId);
    const bind = async (id: string) => {
      await exec(app.db, "update messages set run_id = ? where id = ?", id, messageId);
      if (!w.separate) steer();
      return { runId: id };
    };
    if (!w.separate && waiting && !waiting.input.commandApprovalTurn && waiting.spaceId === spaceId && await runUser(app, waiting.id) === userId
      && (waiting.input.userId ?? userId) === userId && waiting.input.conversationId === conversationId
      && !waiting.input.itemStepApproval && !waiting.input.passedOn && !waiting.input.turnAi && !waiting.input.aiLoginWait && !waiting.input.afterTurn) {
      const ids = (waiting.input.messageIds as string[] | undefined) ?? (typeof waiting.input.messageId === "string" ? [waiting.input.messageId] : []);
      if (guestSender(await messagesById(app, conversationId, ids)) === undefined
        && await updateQueuedRun(app, waiting.id, { input: { ...waiting.input, messageIds: [...ids, messageId], wake: true } })) return bind(waiting.id);
    }
    // 规则的 Agent 在会话里设的唤醒，醒来还按那条规则选的消息模板和文档模板写。
    const setter = w.setBy.runId ? (await getRun(app, w.setBy.runId)).input : undefined;
    const template = setter && inheritedTemplate(setter), docTemplate = setter && inheritedDocTemplate(setter);
    const r = await createRun(app, {
      kind: "ask",
      spaceId, userId,
      title: truncate(`唤醒：${w.note.replace(/\s+/g, " ")}`, 60),
      input: { conversationId, userId, messageIds: [messageId], wake: true, ...(w.separate && { commandApprovalTurn: true }), ...(template ? { template } : {}), ...(docTemplate ? { docTemplate } : {}) },
      lane: conversationId,
      parentId: w.setBy.runId,
    });
    return bind(r.id);
  }
  const origin = target.resumeRunId && target.resumeRunId === w.setBy.runId ? await getRun(app, target.resumeRunId) : null;
  const originInput = (origin?.input ?? {}) as { spec?: string; lark?: unknown; replyAt?: unknown; silent?: unknown; rule?: unknown; assistantScope?: unknown; denyTools?: unknown; execution?: unknown; fullAccess?: unknown };
  // Only a profile continuing its own run inherits that run's delivery scope.
  // Delegating a wake to another profile does not grant it the caller's channel permissions.
  const ownRun = origin && originInput.spec === target.spec && await runUser(app, origin.id) === userId;
  if (ownRun && origin.spaceId && !await can(app, userId, "space.read", origin.spaceId)) return { skipped: "已无权读取原运行的空间" };
  const prev = ownRun ? (origin?.output as { sessionId?: string } | undefined)?.sessionId : undefined;
  const delivery = ownRun ? Object.fromEntries(["lark", "replyAt", "silent", "rule", "assistantScope", "denyTools", "execution", "fullAccess"].filter(k => k in originInput).map(k => [k, originInput[k as keyof typeof originInput]])) : {};
  const r = await createRun(app, {
    kind: "agent",
    spaceId: ownRun && origin.spaceId ? origin.spaceId : personalSpaceId(userId),
    title: truncate(`${target.spec}（唤醒）：${w.note.replace(/\s+/g, " ")}`, 80),
    input: {
      spec: target.spec,
      wake: true,
      ...delivery,
      task: `# 唤醒\n\n${body}\n\n${ownRun ? "这是你自己之前设的，接着当时的工作做。" : `这是 ${w.setBy.agent} 交给你的。`}没有需要告诉本人的就调用 stay_quiet 结束这一轮。`,
      ...(target.conversationId ? { threadId: target.conversationId } : {}),
      ...(prev ? { resumeSessionId: prev } : {}),
    },
    parentId: w.setBy.runId,
    userId,
  });
  return { runId: r.id };
}

/**
 * A plain run_agent (no own topic) finished: its report goes back to the assistant of the conversation
 * it was handed out from, never straight to the chat — the full report of an investigation is material
 * for a reply, not the reply. While the turn that handed it out is still going, this waits for that
 * turn to end (it may be reading the report with read_run); then the assistant gets one turn with the
 * report, unless that turn already read it after it was done.
 */
export async function returnChildReport(app: App, child: { id: string; parentId: string | null }, conversationId: string, agent: string, task: string, answer: string) {
  const parentId = child.parentId;
  const parentLive = !!parentId && !!await one(app.db, "select 1 from runs where id = ? and status in ('queued','running')", parentId);
  // The conversation keeps the report itself (folded on the page); the instructions only go into
  // the assistant's turn (sessions.ts renderMessages).
  const head = [
    `${agent} 交回了「${truncate(task.replace(/\s+/g, " "), 60)}」的报告（运行 ${child.id}）。这是交给你的材料，本人和提问的人都还没看到。`,
    "按报告给本会话写回复：给结论和要紧的依据，不复述它的过程，不整段转贴；交办它的那一轮已经说过的不重复。报告里没有新东西、或已经回答过了，调用 stay_quiet。",
  ].join("\n");
  const report = [truncate(answer, 8000), ...(answer.length > 8000 ? ["", `（报告较长，全文用 read_run ${child.id} 看）`] : [])].join("\n");
  const note = `${head}\n\n${report}`;
  const w: WakeInput = {
    note, target: { conversationId }, setBy: { runId: parentId, agent }, setAt: now(),
    childReport: { runId: child.id, parentId, agent, head, report },
    ...(parentLive ? { onRunEnd: { runId: parentId!, purpose: `report:${child.id}`, expiresAt: new Date(Date.now() + 86400_000).toISOString() } } : {}),
  };
  return createRun(app, { kind: "wake", userId: await runUser(app, child.id), title: truncate(`交回报告：${agent}`, 80), input: w, parentId: child.id });
}

/** The turn that handed a run_agent out read its report (read_run, directly or through omem_call) after it was done. */
async function reportReadBy(app: App, parentId: string, childId: string) {
  const done = (await one<{ finished_at: string | null }>(app.db, "select finished_at from runs where id = ?", childId))?.finished_at;
  if (!done) return false;
  return !!await one(app.db, `select 1 from run_events where run_id = ? and type = 'tool' and at >= ? and instr(data, ?) > 0 and instr(data, 'read_run') > 0
    and json_extract(data, '$.status') = 'completed' limit 1`, parentId, done, childId);
}

registerHandler("wake", async (ctx) => {
  if (typeof ctx.run.input.supervisorTimer === "string")
    return (await import("./supervisor.ts")).checkSupervisorTimer(ctx.app, ctx.run.input.supervisorTimer, ctx.run.input.purpose as string);
  const w = ctx.run.input as WakeInput;
  if (w.childReport?.parentId && await reportReadBy(ctx.app, w.childReport.parentId, w.childReport.runId))
    return { quiet: true, summary: `没有唤醒：交办它的那一轮（${w.childReport.parentId}）已经读过这份报告` };
  if (w.onScript) {
    const userId = await runUser(ctx.app, ctx.run.id);
    const over = await wakeOver(ctx.app, w, userId);
    if (over) return { quiet: true, summary: `没有唤醒：${over}` };
    const { state, check, next, fire, material } = await checkScript(ctx.app, ctx.run, ctx.signal);
    // What the check found and the turn it starts go in together: cut off in between, one that goes on would take the agent as told.
    const r = await withinTx(ctx.app.db, async () => {
      if (state) await setRunOutput(ctx.app, ctx.run.id, { script: state });
      if (check) await keepCheck(ctx.app, { ...check, userId });
      return fire ? await deliverWake(ctx.app, (await getRun(ctx.app, ctx.run.id)).input as WakeInput, userId, fire, material) : {};
    });
    if (next && !r.skipped) throw new ResumeRunAt(Date.parse(next));
    if (!fire) return { quiet: true, summary: "临时观测已到期，没有唤醒" };
    return { quiet: true, summary: r.skipped ? `没有唤醒：${r.skipped}` : `${fire}；已唤醒，运行 ${r.runId}`, runId: r.runId };
  }
  if (w.approvalId) {
    const userId = await runUser(ctx.app, ctx.run.id);
    const r = await deliverFollowUp(ctx.app, w.approvalId, ctx.run.id, userId,
      note => deliverWake(ctx.app, { ...w, separate: true, note: w.note + "\n\n" + note }, userId));
    return { quiet: true, summary: r.skipped ? `没有唤醒：${r.skipped}` : `已唤醒，运行 ${r.runId}`, runId: r.runId };
  }
  const code = w.onRunEnd && await one<{ id: string; status: string }>(ctx.app.db, "select id, status from runs where id = ? and finished_at <= ? and status in ('done','failed','cancelled')", w.onRunEnd.runId, w.onRunEnd.expiresAt);
  const r = w.onRunEnd && !code ? { skipped: "等待编码轮次结束已到期" } : await deliverWake(ctx.app, w, await runUser(ctx.app, ctx.run.id), code && !w.childReport ? `编码轮次 ${code.id} 已结束（${code.status}）` : undefined);
  // Bookkeeping: the turn it starts is listed on its own.
  return { quiet: true, summary: r.skipped ? `没有唤醒：${r.skipped}` : `已唤醒，运行 ${r.runId}`, runId: r.runId };
});

/** The turn's framing when a conversation's agent is woken (sessions.ts). */
export const WAKE_NOTE =
  "这是你（或别的 Agent）之前设的唤醒，不是本人发的消息。按备注接着做：查看进展、继续未完成的步骤。只有要本人做或决定的事，或者事情有了结果（办成、办不成、对方不用了），才写给本人；别人还在跟、你又排了下次复查这类进展，记进事项就够了，调用 stay_quiet（写一句原因）结束这一轮，本人不会收到任何消息。写给本人时不要重复之前已经告诉过本人的内容。";

/** Temporary rules past their time (heartbeat). */
export async function expireTemporaryRules(app: App, at = now()) {
  const due = await all<{ id: string }>(app.db, "select id from rules where temporary is not null and json_extract(temporary, '$.expiresAt') < ?", at);
  const { deleteRule } = await import("../rules/store.ts");
  for (const r of due) await deleteRule(app, r.id);
  return due.length;
}
