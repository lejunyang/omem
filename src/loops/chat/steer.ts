import type { AcpHandle } from "../../kernel/agent/acp/acp.ts";
import type { App } from "../../core/app.ts";
import type { RuleTrigger } from "../rules/actions.ts";
import { all, one, run } from "../../core/db.ts";
import { accessibleSpaces, OWNER, userName } from "../../core/users.ts";
import { addRunEvent, cancelRun, getRun, isAnswer, noteAnswering, passedWorkingRun, queuedInLane, runsInLane, runUser, setRunOutput, stopRequested, updateQueuedRun } from "../../kernel/agent/run/runs.ts";
import { renderMessages } from "../../kernel/agent/session/sessions.ts";
import { runningSayTurn } from "./say.ts";
import { recordWatchMaterial, watchSourceSpaces } from "../../kernel/base/message-origins.ts";
import { findThread, guestSender, messagesById } from "../../kernel/agent/session/threads.ts";
import { isTurnAuthor, messagePerson, othersForTurn, othersNote, turnPerson } from "../../kernel/agent/session/turn-others.ts";

type RunNote = { text: string; delivered: () => void; injecting?: boolean };
const runNotes = new WeakMap<App, Map<string, RunNote[]>>();
/** Host notes share the normal steering transports without inventing a user message. */
export function queueRunSteering(app: App, runId: string, text: string, delivered: () => void) {
  let map = runNotes.get(app);
  if (!map) runNotes.set(app, map = new Map());
  const list = map.get(runId) ?? [];
  const note = { text, delivered };
  list.push(note);
  map.set(runId, list);
  return () => { const at = list.indexOf(note); if (at >= 0) list.splice(at, 1); if (!list.length) map.delete(runId); };
}
function claimRunNotes(app: App, runId: string) {
  const list = runNotes.get(app)?.get(runId);
  const notes = list?.filter(n => !n.injecting);
  if (!notes?.length) return null;
  return { text: notes.map(n => n.text).join("\n\n"), lock: (value: boolean) => { for (const n of notes) n.injecting = value; },
    commit: () => { for (const n of notes) { const at = list!.indexOf(n); if (at >= 0) { list!.splice(at, 1); n.delivered(); } }
      if (!list!.length) runNotes.get(app)?.delete(runId); } };
}

/**
 * Messages sent to a conversation while its turn is running (and wake notes landing there) reach that turn at its next tool call
 * (after the tool's result), the way one adds a note to a coding agent mid-task: the turn takes
 * them into account without being interrupted or redone. Until a tool call picks them up they wait
 * in the conversation's next queued turn, which runs as before when the turn ends first (or calls
 * no more tools). Messages picked up leave that turn; an emptied turn is dropped.
 */
export function takeSteering(app: App, runId: string, hasSay = true): string | null {
  const r = one<{ kind: string; status: string; lane: string | null; input: string }>(app.db, "select kind, status, lane, input from runs where id = ?", runId);
  if (r?.kind === "agent" && r.status === "running" && r.lane?.startsWith("rule:")) return takeTriggers(app, runId, r.lane, JSON.parse(r.input));
  const claim = claimSteering(app, runId, hasSay);
  const notes = claimRunNotes(app, runId);
  if (notes) notes.commit();
  return [claim && claim.commit() ? claim.text : null, notes?.text].filter(Boolean).join("\n\n") || null;
}

// A tool call before the steering acknowledgement must not take the same messages again.
const injecting = new Set<string>();
export async function injectSteering(app: App, runId: string, deliver: AcpHandle["steer"], hasSay = true) {
  const notes = claimRunNotes(app, runId);
  let delivered = false;
  if (notes) {
    notes.lock(true);
    try { if (await deliver(notes.text) === "injected") { notes.commit(); delivered = true; } }
    finally { notes.lock(false); }
  }
  const claim = claimSteering(app, runId, hasSay);
  if (!claim) return delivered;
  injecting.add(runId);
  try {
    claim.recordDelivery();
    if (await deliver(claim.text) !== "injected") return false;
    claim.commit();
    return true;
  } finally {
    injecting.delete(runId);
  }
}

/**
 * The messages waiting for a running conversation turn, as it would read them, without taking them
 * yet: `commit` moves them into the turn (false when the waiting turn changed meanwhile). Used at a
 * tool call (takeSteering) and when the agent takes words mid-turn (sessions.ts steerLiveTurn).
 */
export function claimSteering(app: App, runId: string, hasSay = true) {
  if (injecting.has(runId)) return null;
  const r = one<{ kind: string; status: string; lane: string | null; input: string }>(app.db, "select kind, status, lane, input from runs where id = ?", runId);
  if (!r || r.kind !== "ask" || r.status !== "running" || !r.lane || ending(app, runId)) return null;
  const input = JSON.parse(r.input) as { conversationId?: string; userId?: string; messageId?: string; messageIds?: string[]; itemStepApproval?: string; cardTurnOf?: string; turnAi?: unknown; postAnswer?: boolean };
  const conversationId = input.conversationId;
  // A card authorizes one step, not messages moved in from another turn (in either direction).
  if (!conversationId || input.postAnswer || input.itemStepApproval || input.cardTurnOf || input.turnAi) return null;
  // A turn kept for after this one (front-desk.ts handToAssistant) is about something else.
  const waiting = queuedInLane(app, r.lane, "ask") ? runsInLane(app, r.lane).filter(r => r.kind === "ask" && r.status === "queued" && !r.input.afterTurn) : [];
  const next = waiting.find(r => r.input.passedOn && passedWorkingRun(app, r.input) === runId) ?? waiting.at(-1);
  if (!next || next.input.postAnswer || next.input.itemStepApproval || next.input.cardTurnOf || next.input.turnAi) return null;
  if (next.input.passedOn && passedWorkingRun(app, next.input) !== runId) return null;
  const transfer = next.input.passedOn as { frontRunId: string } | undefined;
  const ids = (next.input.messageIds as string[] | undefined) ?? [];
  // Wake notes (an approved command, a delegated report, a wake set earlier) join too: waiting behind
  // the turn that is still on the same work would only hand them over after it gave up on them.
  // Routine signals stay in the next turn, even when an urgent message shares its batch.
  const msgs = messagesById(app, conversationId, ids).filter((m) => !m.meta.situationRoutine && (m.role === "user" ? !m.meta.answer : !!m.meta.wake));
  if (!msgs.length || msgs.some((message) => message.meta.firstLookRequested)) return null;
  const turnOwner = runUser(app, runId), nextOwner = runUser(app, next.id);
  const turnUser = input.userId ?? turnOwner, sender = (next.input.userId as string | undefined) ?? nextOwner;
  const work = getRun(app, runId);
  const person = messagePerson(msgs);
  const author = turnPerson(app, work);
  // A wake can carry an approval or a private report. Never treat it like a new speaker
  // adding to someone else's turn, even when both people can read all the same spaces.
  if (msgs.some(m => m.meta.wake) && (transfer || work.input.passedOn || work.input.aiLoginWait
    || author !== turnUser || turnUser !== sender || turnUser !== turnOwner || sender !== nextOwner || next.spaceId !== work.spaceId)) return null;
  const other = transfer && !isTurnAuthor(person, author);
  const mode = other && othersForTurn(app, work);
  if (mode === "separate") return null;
  if (transfer) {
    const front = getRun(app, transfer.frontRunId);
    const authorized = new Set(front.input.messageIds as string[]);
    if (front.input.conversationId !== conversationId || msgs.some(m => !authorized.has(m.id))) return null;
  } else if (!(person === OWNER && author?.startsWith("guest:") && !msgs.some(m => m.meta.speaker))
    && !mayJoinTurn(app, turnUser, sender, msgs, input.messageIds ?? [input.messageId])) return null;
  const taken = new Set(msgs.map((m) => m.id));
  const text = [
    "",
    "---",
    "# 你工作期间收到的新消息",
    "",
    renderMessages(msgs, app),
    "",
    mode ? othersNote(app, work, person, mode, msgs[0].meta) : hasSay && runningSayTurn(app, runId)
      ? "问进度或现在就能答：立刻用 say 回一句，再接着做。补材料或改要求：并入当前工作，冲突时以新消息为准。另一件事：用 say 说一声什么时候看，手上的做完再接着做它。say 说过的不保留，最后的回答要一并回应这些消息。"
      : "结合它们继续当前的工作，不用停下重来；和正在做的事冲突时以新消息为准。最后的回复要一并回应它们。",
    ...(!other && sender !== turnUser ? [`这一轮按${turnUser === OWNER ? "本人" : userName(app, turnUser)}的权限进行（补充的人能看到的不比这少），补充里要的东西也只在这个范围里做；回复时一并回应补充的人。`] : []),
  ].join("\n");
  const commit = () => {
    const now = getRun(app, next.id);
    if (now.status !== "queued" || ending(app, runId)) return false;
    const rest = ((now.input.messageIds as string[] | undefined) ?? []).filter((id) => !taken.has(id));
    if (rest.length) {
      if (!updateQueuedRun(app, next.id, { input: { ...now.input, messageIds: rest } })) return false;
    } else {
      // Whoever waits for that turn's answer (a chat channel) learns it was taken by this one.
      setRunOutput(app, next.id, { steeredInto: runId });
      cancelRun(app, next.id);
      if (one<{ status: string }>(app.db, "select status from runs where id = ?", next.id)?.status !== "cancelled") return false;
    }
    for (const id of taken) {
      if (transfer) run(app.db, "update messages set run_id=?, meta=json_set(meta,'$.frontHandled',?) where id=?", runId, runId, id);
      else run(app.db, "update messages set run_id = ? where id = ?", runId, id);
    }
    // A person's words now wait on this turn (a wake-up the owner wrote into): its model calls go first from here on.
    if (isAnswer(next)) noteAnswering(runId);
    const before = (one<{ s: string | null }>(app.db, "select json_extract(output, '$.steered') s from runs where id = ?", runId)?.s);
    setRunOutput(app, runId, { steered: [...(before ? (JSON.parse(before) as string[]) : []), ...taken] });
    addRunEvent(app, runId, "status", { text: `收到 ${taken.size} 条补充消息，交给正在进行的这一轮` });
    return true;
  };
  const recordDelivery = () => {
    const thread = findThread(app, conversationId);
    const anchor = input.messageIds?.[0] ?? input.messageId;
    if (thread?.channel === "listen" && anchor) recordWatchMaterial(app, anchor, watchSourceSpaces(app, thread.spaceId, msgs));
  };
  return { text, commit, recordDelivery };
}

/**
 * Whether words from `sender` may join a turn running (or waiting) for `turnUser`. The turn keeps its
 * own user's permissions, so another person may add to it only when they can see at least everything
 * that user can: their words never reach further than their own access. The owner's words never join
 * a member's turn: there they would lose the owner's own tools (sending files, the owner's logins) and
 * run on the member's; they get a turn of their own after it.
 * A colleague who is not a user (asker, a watched chat's speaker) never joins someone else's turn.
 */
export function mayJoinTurn(app: App, turnUser: string, sender: string, msgs: { meta: Record<string, unknown> }[], initialIds: unknown) {
  // Guest questions in the owner’s group run under the same omem user as the owner.
  // Keep their mounted /tmp bound to its original speaker when merging or steering.
  if (turnUser === OWNER) {
    const initial = all<{ meta: string }>(app.db, "select meta from messages where id in (select value from json_each(?))", JSON.stringify(initialIds));
    const before = guestSender(initial.map(row => ({ meta: JSON.parse(row.meta) })));
    const after = guestSender(msgs);
    if (before === null || before !== after) return false;
  }
  if (sender === turnUser) return true;
  if (sender === OWNER) return false;
  if (msgs.some((m) => typeof m.meta.asker === "string" || typeof m.meta.speaker === "string")) return false;
  const theirs = accessibleSpaces(app, sender);
  if (theirs === null) return true;
  const turn = accessibleSpaces(app, turnUser);
  return turn !== null && turn.every((s) => theirs.includes(s));
}

/**
 * A turn on its way out takes nothing more: it was asked to stop, or another run does it again
 * (switch_run_ai). That run is the next one queued in the lane, with the same messages: taking them
 * here would cancel it while this one ends too, and the conversation would get no answer at all.
 */
function ending(app: App, runId: string) {
  if (stopRequested(runId)) return true;
  return !!one<{ r: string | null }>(app.db, "select json_extract(output, '$.replacedBy') r from runs where id = ?", runId)?.r;
}

/**
 * The same rule fired again in this chat while this run works on it (rules/actions.ts joinLane): the
 * triggers waiting in the lane's next run come to this one, which drops that run. With separate replies
 * only what a person added to this run's own topic does (queueRuleSupplement).
 */
function takeTriggers(app: App, runId: string, lane: string, input: { firstLook?: unknown; rule?: { id?: string; merge?: boolean; mergeReply?: string }; lark?: { chats?: string[] | null } }): string | null {
  if (input.firstLook || input.rule?.merge === false || ending(app, runId)) return null;
  const separate = input.rule?.mergeReply === "separate";
  const next = runsInLane(app, lane).findLast(r => r.kind === "agent" && r.status === "queued" && !r.input.firstLook && !r.input.handover
    && (r.input.rule as { id?: string; mergeReply?: string } | undefined)?.id === input.rule?.id
    && ((r.input.rule as { mergeReply?: string } | undefined)?.mergeReply === "separate") === separate
    && (!separate || r.input.frontRuleContinuation)
    && !(r.input.triggers as RuleTrigger[] | undefined)?.some(t => t.front && t.front.targetRunId !== runId));
  if (!next) return null;
  const triggers = (next.input.triggers as RuleTrigger[] | undefined) ?? [];
  if (!triggers.length) return null;
  setRunOutput(app, next.id, { steeredInto: runId });
  cancelRun(app, next.id);
  if (one<{ status: string }>(app.db, "select status from runs where id = ?", next.id)?.status !== "cancelled") return null;
  markRuleFrontHandled(app, triggers, runId);
  const more = (next.input.moreTriggers as number | undefined) ?? 0;
  const before = one<{ s: string | null }>(app.db, "select json_extract(output, '$.joinedTriggers') s from runs where id = ?", runId)?.s;
  setRunOutput(app, runId, { joinedTriggers: (before ? Number(before) : 0) + triggers.length + more });
  addRunEvent(app, runId, "status", { text: triggers.every(t => t.front) ? `收到 ${triggers.length + more} 条补充消息，交给正在进行的这一轮` : `规则又触发了 ${triggers.length + more} 次，并入正在进行的这一轮` });
  return ["", "---", triggerNote(triggers, more, !!input.lark?.chats?.length, "你处理期间")].join("\n");
}

export function markRuleFrontHandled(app: App, triggers: RuleTrigger[], runId: string) {
  for (const t of triggers) if (t.front) run(app.db, "update messages set meta=json_set(meta,'$.frontHandled',?) where id=?", runId, t.front.messageId);
}

/** The joined triggers as the agent reads them, and how to answer them (also for a run that starts with several, jobs.ts). */
export function triggerNote(triggers: RuleTrigger[], more: number, canPost: boolean, when: string, separate = false) {
  const materials = triggers.map((t, i) => `## 追加事件 ${i + 1}${t.messageId ? `（飞书消息 ${t.messageId}${t.topicId ? `，话题 ${t.topicId}` : ""}）` : ""}\n\n${t.material ?? t.summary}${t.front?.instruction ? `\n\n${t.front.instruction}` : ""}\n`);
  // Separate replies (rules/actions.ts): a wave waited together, each still done and answered on its own.
  if (separate)
    return [
      `# ${when}同一条规则又触发了 ${triggers.length + more} 次，这一轮一起处理`,
      "",
      ...materials,
      more ? `- ……另有 ${more} 条，没有列出` : "",
      "",
      "连同本条，每一条都要独立完成任务说明里的操作、核对它自己的结果；调查可以复用，同一个报警重复出现的，结论可以指向第一次的处理，但它自己的操作仍要做。先处理看起来最紧急的（如 P0、影响面大的），再处理其余的。",
      canPost
        ? "每一条处理完就用 lark_send 回复那条消息（reply_to 填它的消息 id，in_thread=true），不要等全部做完再一起回；本条的结论作为最后的回答。"
        : "最后的回答里逐条写结论。",
    ].filter((x) => x !== "").join("\n");
  if (triggers.length && triggers.every(t => t.front))
    return [
      `# ${when}有人在这个话题里补充了 ${triggers.length + more} 条`,
      "",
      ...materials,
      "",
      "说的是这个话题里正在处理的这件事，不是新的触发：不用重新开始，结合它们接着做，最后的结论一并回应补充的人。",
    ].join("\n");
  return [
    `# ${when}同一条规则又触发了 ${triggers.length + more} 次`,
    "",
    ...materials,
    more ? `- ……另有 ${more} 条，没有列出` : "",
    "",
    "它们并进了你这一轮：不用重新开始，结合它们接着处理。原因相同的一起下结论，不要逐条重复同样的话；",
    canPost
      ? "要分别答复的，用 lark_send 回复对应的消息（reply_to 填它的消息 id，in_thread=true），或在最后的回答里写明结论覆盖了哪几条。"
      : "最后的回答里写明结论覆盖了哪几条。",
  ].filter((x) => x !== "").join("\n");
}
