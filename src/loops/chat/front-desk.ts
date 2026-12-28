export { takeWorkTopicSupplement } from "../../context/work/agent-work.ts";
import { seqEvery, seqFilter, seqMap, seqSome } from "../../core/seq.ts";
import { PAIR_LABELS } from "./pair/pair-labels.ts";
import type { App } from "../../core/app.ts";
import { all, one, dbTurnAtFirstQuery } from "../../core/db.ts";
import { relatedSpaces, findSpace, createSpace } from "../../core/spaces.ts";
import { nameForOthers, OWNER, scopeFor, turnSpaceFor, userName } from "../../core/users.ts";
import { hostConsent } from "../../kernel/tools/approval.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { runSubjects } from "../../kernel/identity/run-subjects.ts";
import { audit, isOwner } from "../../kernel/identity/permissions.ts";
import { aiLine } from "../../kernel/agent/ai/model-names.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { guestPolicyOf } from "../../kernel/channels/points.ts";
import { queueRuleSupplement, type RuleTrigger } from "../rules/actions.ts";
import { findRule } from "../rules/store.ts";
import { workInConversation } from "../../context/work/agent-work.ts";
import { FRONT_AFTER_MS, flushRecoveredReplies, queueTurn, retryChannelReply, replyAddress, workingTurn, type Inbound } from "../../kernel/agent/session/inbox.ts";
import { interimProgress, liveProgress, seesProgress, workTreeText } from "./live-progress.ts";
import { longTaskInThread } from "../supervise/long-tasks.ts";
import { runForest, type Reader } from "./progress-runs.ts";
import { quickRoleAI } from "../../kernel/agent/backends/quick-role-ai.ts";
import { addRunEvent, cancelRun, getRun, isAnswer, isStopping, runUser, setRunOutput, stopRequested, type Run, type RunContext } from "../../kernel/agent/run/runs.ts";
import { releaseGuestCards } from "../../kernel/agent/commands/command-gate.ts";
import { runRole } from "../../kernel/agent/run/runner.ts";
import { renderMessages, steerLiveTurn, threadActor } from "../../kernel/agent/session/sessions.ts";
import { addMessage, getThread, guestSender, messagesById, type Thread, type ThreadMessage } from "../../kernel/agent/session/threads.ts";
import { isTurnAuthor, messagePerson, othersForTurn, othersNote, turnPerson } from "../../kernel/agent/session/turn-others.ts";

// Keep the cold prompt small enough for the cheap tier; older detail yields to the current turn.
const SNAPSHOT_CHARS = 6000;
// A week includes recent unfinished follow-ups without revisiting the whole conversation.
const RELATED_DAYS_MS = 7 * 86400_000;
// Include only a few other roots inline; their full trees remain readable by id.
const RELATED_SHOWN = 3;

const triggersOf = (r: Run) => (r.input.triggers as RuleTrigger[] | undefined) ?? [];
/**
 * Whether a trigger's work goes on in this topic. A trigger posted in the chat itself has no topic yet: the
 * run's answer opens one under it, so the topic is known by the message it started from (`rootId`), or by
 * what the capture stored for that message since.
 */
const inTopic = async (app: App, t: RuleTrigger, topicId: string, rootId?: string) => t.topicId ? t.topicId === topicId
  : !!t.messageId && (t.messageId === rootId || t.messageId === topicId
    || (await one<{ thread_id: string | null }>(app.db, "select thread_id from lark_messages where message_id=?", t.messageId))?.thread_id === topicId);
/** A message already in a topic stays there: Feishu cannot open a topic inside one. */
export const staysHere = (thread: Thread, messages: Pick<ThreadMessage, "meta">[]) => !!thread.key?.includes("#") || !!replyAddress(messages).larkInThread;
const active = (r: Run) => r.status === "running" && !stopRequested(r.id) && !r.output.replacedBy;

/**
 * The work under way that a new message from `person` goes to the front desk for. `named`: the message names
 * an AI for its own turn (`/claude …`), which only a turn nobody waits on makes it wait behind.
 * A rule's run counts only in the topic it works in: elsewhere in the chat the assistant answers as usual.
 */
export async function frontWork(app: App, thread: Thread, inb: Inbound, person: string, named = false) {
  const ask = await workingTurn(app, thread.id);
  if (named) return ask && !isAnswer(ask) ? [ask] : [];
  const topicId = inb.topicId;
  const ruleRuns = topicId && inb.addressedToBot && inb.isGroup && inb.chatId && (inb.channel === "lark" || inb.channel?.startsWith("lark:"))
    ? await seqFilter(await seqMap(await all<{ id: string }>(app.db, `select id from runs where kind='agent' and status='running' and lane like 'rule:%'
        and substr(lane,-length(?))=? and json_type(input,'$.rule')='object' order by rowid`, `:${inb.chatId}`, `:${inb.chatId}`), r => getRun(app, r.id)), async r => active(r) && await seqSome(triggersOf(r), t => inTopic(app, t, topicId, inb.topicRootId)))
    : [];
  // A turn nobody waits on (a wake-up, a coordination turn) counts as old at once: a person's new message
  // does not wait minutes behind it for a word.
  const old = ask && (!isAnswer(ask) || ask.startedAt && Date.now() - Date.parse(ask.startedAt) >= FRONT_AFTER_MS);
  // The owner may stop anyone's turn, but their words never join a member's or a colleague's turn
  // (steer.ts mayJoinTurn): without the front desk they would only wait behind it.
  const author = ask && await turnPerson(app, ask);
  const notTheirs = ask && (!isTurnAuthor(person, author!) || person === OWNER && author !== OWNER);
  return [...(ask && (ruleRuns.length || old || notTheirs) ? [ask] : []), ...ruleRuns];
}

async function otherWork(app: App, threadId: string, workingRunId: string, reader: Reader, ownPerson?: string) {
  const mine = async (id: string) => !ownPerson || await turnPerson(app, await getRun(app, id)) === ownPerson;
  const roots = await seqFilter(await all<{ id: string }>(app.db, "select id from runs where lane=? and kind='ask' and id!=? and created_at>=? order by created_at desc",
    threadId, workingRunId, new Date(Date.now() - RELATED_DAYS_MS).toISOString()), r => mine(r.id));
  const lines: string[] = [];
  const work = await workInConversation(app, threadId, { includeRoot: true });
  if (work && work.askRunId !== workingRunId && await mine(work.askRunId) && await seesProgress(app, work.askRunId, reader)) {
    const status = work.awaitingUser ? "等本人" : work.rounds.some(r => r.status === "queued") ? "进行中" : "最近一轮已结束";
    lines.push(`工作会话（运行 ${work.askRunId}）：${truncate(work.title, 150)} · ${status}`);
  }
  const task = await longTaskInThread(app, threadId);
  if (task && !ownPerson?.startsWith("guest:") && !["ended", "done"].includes(task.status) && (reader.user === task.userId || reader.user === OWNER) && (!reader.spaces || reader.spaces.includes(task.spaceId))) {
    const latest = (await one<{ id: string }>(app.db, "select id from runs where kind='supervise' and lane=? order by created_at desc limit 1", `supervisor:${task.id}`))?.id;
    const status = { draft: "等确认", active: "进行中", paused: "暂停", done: "已完成", ended: "已结束" }[task.status];
    lines.push(`长任务 ${task.id}${latest && await seesProgress(app, latest, reader) ? `（运行 ${latest}）` : ""}：${truncate(task.goal, 150)} · ${status}`);
  }
  if (!roots.length) return lines.join("\n\n");
  try {
    const forest = await runForest(app, roots.map(r => r.id), reader);
    const active = new Set<string>();
    for (const node of forest.nodes.values()) {
      if (node.status !== "running" && node.status !== "queued") continue;
      // Continued coding runs are connected by continueFrom even if there is no parent_id edge.
      const parents = [node.parent, node.first];
      while (parents.length) {
        const id = parents.pop();
        if (!id || active.has(id)) continue;
        const parent = forest.nodes.get(id);
        if (!parent) continue;
        active.add(id);
        parents.push(parent.parent, parent.first);
      }
    }
    for (const { id } of roots.filter(r => active.has(r.id)).slice(0, RELATED_SHOWN)) {
      lines.push(`较早一轮 ${id}：${truncate(forest.nodes.get(id)!.title, 100)}\n${truncate(await workTreeText(app, id, reader), 500)}`);
    }
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 413)) throw e;
    const visible = (await seqFilter(roots, r => seesProgress(app, r.id, reader))).slice(0, RELATED_SHOWN);
    lines.push(`会话此前派出的工作过多，请按运行细看：${visible.map(r => r.id).join("、")}`);
  }
  return lines.join("\n\n");
}

async function publicWork(app: App, working: Run) {
  // Read only states and counts, never titles, ids or results, for runs the sender cannot inspect.
  const states = await all<{ status: string }>(app.db, "select status from agent_work_tasks where work_id=? order by seq",
    typeof working.output.boardId === "string" ? working.output.boardId : working.id);
  const children = states.length ? states : await all<{ status: string }>(app.db, `with recursive tree(id) as (
    values(?) union select r.id from tree join runs r
      on r.parent_id=tree.id or json_extract(r.input,'$.continueFrom')=+tree.id
  ) select status from tree join runs using(id) where tree.id!=?`, working.id, working.id);
  const counts = new Map<string, number>();
  for (const { status } of children) counts.set(status, (counts.get(status) ?? 0) + 1);
  return children.length ? `${children.length} 块（${[...counts].map(([state, count]) => `${state} ${count} 块`).join("、")}）` : "";
}

export async function workSnapshot(app: App, threadId: string, working: Run, reader: Reader, person = reader.user, limit = SNAPSHOT_CHARS) {
  const thread = await getThread(app, threadId);
  const rule = working.input.rule as { id: string; name?: string; merge?: boolean } | undefined;
  const full = isTurnAuthor(person, await turnPerson(app, working));
  const at = working.startedAt;
  const ai = full && working.ai && await aiLine(working.ai);
  const words = async (ids: unknown) => (await messagesById(app, threadId, ids)).filter(m => m.role === "user").slice(-6).reverse()
    .map(m => `- msg:${m.id} ${truncate(m.text, 300)}`).join("\n");
  const [chat, keyTopic] = (thread.key ?? "").split("#");
  const last = rule && !full ? await one<{ meta: string }>(app.db, "select meta from messages where conversation_id=? and role='user' order by created_at desc limit 1", threadId) : undefined;
  const here = JSON.parse(last?.meta ?? "{}") as { topicId?: string; topicRootId?: string };
  const topic = here.topicId ?? keyTopic;
  const events = rule ? (await seqMap((await seqFilter(triggersOf(working), async t => full || t.messageId && (!topic || await inTopic(app, t, topic, here.topicRootId)))).slice(-6), async t => {
    const summary = full ? t.summary : t.publicSummary ?? (await one<{ content: string }>(app.db, "select content from lark_messages where message_id=? and chat_id=?", t.messageId, chat))?.content;
    return summary ? `- ${truncate(summary, 300)}` : "";
  })).filter(Boolean).join("\n") : "";
  const initial = rule ? events : await words(working.input.messageIds ?? [working.input.messageId]);
  const joined = await words(working.output.steered);
  const tree = (full && await workTreeText(app, working.id, reader)) || await publicWork(app, working);
  const other = await otherWork(app, threadId, working.id, reader, !full || person.startsWith("guest:") ? person : undefined);
  const progress = (full && await liveProgress(app, working, reader, threadId)) || await interimProgress(app, working.id, threadId);
  const paired = working.output.pairing as { looks?: number } | undefined;
  const look = full && paired?.looks && await seesProgress(app, working.id, reader) ? await one<{ verdict: "ok" | "nudge" | "ask-owner"; text: string; suggestion: string }>(app.db,
    "select verdict,text,suggestion from pair_looks where run_id=? and verdict is not null order by look_no desc limit 1", working.id) : undefined;
  const describ = rule && full && ((await findRule(app, rule.id))?.description ?? rule.name);
  const policy = !isTurnAuthor(person, await turnPerson(app, working)) ? ` · 别人的补充：${await othersForTurn(app, working)} · 你不能停止这轮` : "";
  const noMerge = rule && (rule.merge === false || working.input.firstLook);
  return truncate([
    `## ${rule ? "正在处理的规则运行" : "正在处理的对话轮"}（${working.id}）\n${at ? `已用 ${Math.max(0, Math.floor((Date.now() - Date.parse(at)) / 1000))} 秒` : "开始时间未记录"}${full && at ? ` · 开始：${at}` : ""}${ai ? ` · AI：${ai}` : ""}${policy}${noMerge ? " · 规则不接收追加事件" : ""}`,
    !full && "这轮由别人发起：它的运行记录和会话读不到（read_run、work_status、read_conversation 会被拒绝），进展只有这里写的。",
    describ && `规则说明：${truncate(describ, 450)}`,
    initial && `${rule ? "触发事件摘要" : "用户原话"}：\n${truncate(initial, 850)}`,
    joined && `已并入的消息：\n${truncate(joined, 450)}`,
    look && `${PAIR_LABELS.name} 最近看进展：${PAIR_LABELS.watchVerdicts[look.verdict]} · ${truncate(look.text, 180)}${look.suggestion ? `\n建议：${truncate(look.suggestion, 180)}` : ""}`,
    tree && `### 派出的工作\n${truncate(tree, 1350)}`,
    progress && `### 工作轮的进展\n${progress}`,
    other && `## 会话里其他还没结束的工作\n${other}`,
  ].filter(Boolean).join("\n\n"), limit);
}

// Targets and message ids are bound to this invocation, never supplied by the agent.
export async function frontToolRun(ctx: { app: App; runId: string | null; userId: string; role?: string }) {
  if (ctx.role !== "front-desk" || !ctx.runId || await runUser(ctx.app, ctx.runId) !== ctx.userId) throw new HttpError(403, "只有前台轮能用这个工具");
  const front = await getRun(ctx.app, ctx.runId);
  if (front.kind !== "front" || front.status !== "running" || stopRequested(front.id)) throw new HttpError(409, "这次前台轮已不在运行");
  return front;
}

export async function frontInput(app: App, front: Run) {
  const thread = await getThread(app, String(front.input.conversationId));
  const userId = await runUser(app, front.id);
  const messages = await messagesById(app, thread.id, front.input.messageIds);
  if (!messages.length) throw new HttpError(404, "前台轮的消息已不存在");
  const person = messagePerson(messages);
  const ids = (front.input.workingRunIds as string[] | undefined) ?? [String(front.input.workingRunId)];
  return { thread, userId, person, messages, work: await seqMap(ids, id => getRun(app, id)) };
}

/** What the turn a front run queues keeps from the message: the AI it named, and what that command noted (inbox.ts). */
export const carried = (front: Run) => ({
  ...(front.input.turnAi ? { turnAi: front.input.turnAi } : {}),
  ...(Array.isArray(front.input.commandNotes) ? { commandNotes: front.input.commandNotes } : {}),
});

function selectedWork(work: Run[], id?: string) {
  return id ? work.find(r => r.id === id) : work.length === 1 ? work[0] : undefined;
}
export const openingSeparate = new Set<string>();

const chooseWork = "请用 run_id 指定快照里的一个工作轮。";

export async function passToTurn(app: App, front: Run, id?: string): Promise<string> {
  const { thread, userId, person, messages, work } = await frontInput(app, front);
  const out = (await getRun(app, front.id)).output;
  if (out.handedTo || openingSeparate.has(front.id)) return "这几条消息已经另行交给主助手。";
  const working = selectedWork(work, id ?? out.passedTarget as string | undefined);
  if (!working) return chooseWork;
  const isRule = working.kind === "agent";
  if (!out.passedTo) {
    const own = isTurnAuthor(person, await turnPerson(app, working));
    const mode = own ? null : await othersForTurn(app, working);
    // Where the message goes when the work does not take it: a turn of its own, here or in a topic from it.
    const apart = staysHere(thread, messages) || !await workingTurn(app, thread.id) ? "请当场答，或用 hand_to_assistant 让主助手在这里单独答。" : "请当场答，或用 start_separate 另开。";
    if (mode === "separate") return `这位发起人的设置不接收别人的补充；${apart}`;
    let next: string;
    if (isRule) {
      const triggers = await seqMap(messages, async m => ({ messageId: typeof m.meta.externalId === "string" ? m.meta.externalId : null,
        senderId: typeof m.meta.larkSenderId === "string" ? m.meta.larkSenderId : undefined,
        topicId: typeof m.meta.topicId === "string" ? m.meta.topicId : (thread.key ?? "").split("#")[1] ?? null, at: m.createdAt,
        summary: `有人在群里 @ 机器人补充：${truncate(m.text, 450)}`, publicSummary: truncate(m.text, 450), material: `有人在群里 @ 机器人补充：\n${await renderMessages([{ ...m, meta: { userId: m.meta.userId, asker: m.meta.asker } }], app)}`,
        front: { messageId: m.id, targetRunId: working.id, sender: person, instruction: mode ? await othersNote(app, working, person, mode, m.meta) : "这是本人直接给这条规则的指令，在规则允许的范围内照做。" },
      }));
      const queued = await queueRuleSupplement(app, working, triggers);
      if (!queued) return `这条规则不接收追加事件；${apart}`;
      next = queued;
    } else {
      next = (await queueTurn(app, thread, messages, { userId, trigger: front.trigger, answer: true, input: { passedOn: { frontRunId: front.id, targetRunId: working.id }, ...carried(front) } }))!.runId;
    }
    await setRunOutput(app, front.id, { passedTo: next, passedTarget: working.id });
    // A new instruction may follow a grant. Refresh old denials on the next read, without lending a login.
    if (person === userId && await isOwner(app, userId) && await memberTurn(app, working) && active(working))
      await setRunOutput(app, working.id, { accessRecheckAt: Date.now() });
    if (!isRule && active(working)) await steerLiveTurn(app, thread.id).catch(e => console.warn(`[omem] 前台转交 ${front.id}：${(e as Error).message}`));
  } else if (out.passedTarget && out.passedTarget !== working.id) return "这几条消息已经转交给另一个工作轮。";
  const taken = await one(app.db, "select 1 from messages where id=? and json_extract(meta,'$.frontHandled')=?", messages[0].id, working.id);
  if (taken) return "正在处理的那一轮已接到这几条消息。";
  // A message that named an AI is not mixed into a turn on another one (steer.ts): it gets a turn of its own.
  if (front.input.turnAi && active(await getRun(app, working.id))) return "这条消息指定了 AI：等正在处理的那一轮结束，用指定的 AI 另起一轮处理。";
  if (active(await getRun(app, working.id))) return "已转给正在处理的那一轮，等它接走；没接到的话会另起一轮处理。";
  return "刚才那一轮已经结束，这条消息接着处理。";
}

export async function stopWorkingTurn(app: App, front: Run, reason: string, id?: string) {
  const { person, work } = await frontInput(app, front);
  const previous = (await getRun(app, front.id)).output.stoppedTurn;
  if (previous) return String(previous);
  const working = selectedWork(work, id);
  if (!working) return chooseWork;
  if (!isTurnAuthor(person, await turnPerson(app, working))) return working.kind === "agent" ? `只有${await nameForOthers(app, OWNER)}可以停止规则的运行。` : `只有这轮的发起人或${await nameForOthers(app, OWNER)}可以停止它。`;
  if (!active(working)) return "那一轮已结束，不用再停。";
  await cancelRun(app, working.id);
  const text = `已要求停止工作轮 ${working.id}。已派出的任务不受影响。`;
  await setRunOutput(app, front.id, { stoppedTurn: text, stopReason: reason });
  return text;
}

/** A turn of the owner's assistant answering a colleague without an omem account: its declared commands wait for the owner (credential-outcome.ts guestCredential). */
export const answersColleague = async (app: App, r: Run) => r.kind === "ask" && await runUser(app, r.id) === OWNER && !!(await turnPerson(app, r))?.startsWith("guest:");
/** A member's own turn: its read-only commands may fall back to the owner's login (credential-execution.ts). */
export const memberTurn = async (app: App, r: Run) => r.kind === "ask" && await runUser(app, r.id) !== OWNER;

/** Members can ask the holder to lend a read-only login for their own active turn only.
 * The front desk may have finished by the time the holder answers. The work must still be live. */
export async function requestOwnerLogin(ctx: ToolContext, id?: string, purpose?: string) {
  const { app, userId, runId } = ctx;
  const holder = (await hostAccount(app)).userId;
  if (userId === holder) return useOwnerLogin(app, await frontToolRun(ctx), id);
  const approved = ctx.approved && ctx.approvedBy === holder && ctx.accountGrant === "use_owner_login";
  if (!runId || ctx.role !== "front-desk" || ctx.actor !== "agent" || ctx.shadow || ctx.view)
    throw new HttpError(403, "只能由自己的前台轮申请借用登录");
  const front = approved ? await getRun(app, runId) : await frontToolRun(ctx);
  if (front.kind !== "front" || !["running", "done"].includes(front.status) || stopRequested(runId))
    throw new HttpError(409, "原申请已失效");
  const data = await frontInput(app, front);
  if (data.userId !== userId || guestSender(data.messages) !== undefined || data.messages.some(m => messagePerson([m]) !== userId))
    throw new HttpError(403, "只能由申请人自己的消息发起");
  const own = await seqFilter(data.work, async r => r.kind === "ask" && r.input.conversationId === data.thread.id &&
    await runUser(app, r.id) === userId && await turnPerson(app, r) === userId);
  const target = selectedWork(own, id);
  if (!target || !active(target)) throw new HttpError(403, "只能给当前会话里自己正在运行的工作轮申请");
  const subjects = await runSubjects(app, target.id);
  if (subjects.beneficiaryId !== userId || subjects.identityId !== userId)
    throw new HttpError(403, "代办的工作轮不能申请借用登录");
  if (target.output.ownerLogin) return "这次工作轮已获准借用登录。";
  const why = purpose?.trim() || truncate(target.title, 160);
  const waiting = await hostConsent(ctx, "use_owner_login", { run_id: target.id, purpose: why },
    `借用你的登录，供工作轮「${truncate(target.title, 100)}」后续的只读命令使用，限这次工作结束前。用途为${why}。写操作仍用申请人自己的登录`);
  if (waiting) return waiting;
  const details = { at: new Date().toISOString(), frontRunId: runId, messageId: data.messages[0].id, requestedBy: userId, approvedBy: holder, purpose: why };
  if (!active(await getRun(app, target.id))) throw new HttpError(409, "工作轮已结束");
  await setRunOutput(app, target.id, { ownerLogin: details });
  await audit(app, holder, "credentials.owner-login", target.id, details);
  await addRunEvent(app, target.id, "status", { text: "账号持有人已同意这次工作轮借用登录执行只读命令，写操作仍用自己的账号。" });
  return "已同意这次工作轮借用登录，限后续只读命令。";
}

/**
 * The owner said, in the conversation where such a turn is working, that it may use their login. The host
 * knows the message is theirs; the front desk only reads what they meant. A turn answering a colleague:
 * its declared commands run as in the owner's own turn (writes a rule or the plugin holds still ask), and
 * the cards it is waiting on are approved. A member's turn: its read-only commands go to the owner's login
 * directly (credential-execution.ts ownerSaid); writes keep the member's own login. Nothing lasts beyond this run.
 */
export async function useOwnerLogin(app: App, front: Run, id?: string) {
  const { person, messages, work } = await frontInput(app, front);
  if (person !== OWNER || guestSender(messages) !== undefined) return `只有${await nameForOthers(app, OWNER)}自己在这个会话里说了才算数；这条消息不是${await nameForOthers(app, OWNER)}发的。`;
  const turns = await seqFilter(work, async r => await answersColleague(app, r) || await memberTurn(app, r));
  const working = selectedWork(turns, id);
  if (!working) return turns.length ? chooseWork : "这里没有替同事或成员干活的工作轮；自己的轮次本来就用自己的登录。";
  if (!active(working)) return "那一轮已结束，不用再放行。";
  const member = await memberTurn(app, working) ? await userName(app, await runUser(app, working.id)) : null;
  if (!(await getRun(app, working.id)).output.ownerLogin) {
    await setRunOutput(app, working.id, { ownerLogin: { at: new Date().toISOString(), frontRunId: front.id, messageId: messages[0].id } });
    await audit(app, OWNER, "credentials.owner-login", working.id, { runId: working.id, frontRunId: front.id, messageId: messages[0].id });
    await addRunEvent(app, working.id, "status", { text: member
      ? `${await nameForOthers(app, OWNER)}在会话里说这一轮用他的登录：之后的只读命令直接用他的登录跑，写操作仍用${member}自己的。`
      : `${await nameForOthers(app, OWNER)}在会话里说这一轮用自己的登录：之后的命令不再逐条等批准，规则或插件拦下的写操作仍会问。` });
  }
  if (member) return `已放行：这一轮之后的只读命令直接用${await nameForOthers(app, OWNER)}的登录跑；写操作仍用${member}自己的登录，他没权限时照旧请${await nameForOthers(app, OWNER)}批。消息里还有别的要求就再用 pass_to_turn 转给工作轮。`;
  const released = await releaseGuestCards(app, working.id);
  return `已放行：这一轮之后的命令直接用${await nameForOthers(app, OWNER)}的登录跑${released ? `，等着的 ${released} 张审批卡片已批准` : ""}；规则或插件拦下的写操作仍会单独问。消息里还有别的要求就再用 pass_to_turn 转给工作轮。`;
}

/** The message gets a turn of its own in this conversation: at once, or in a topic after the turn at work there. */
export async function handToAssistant(app: App, front: Run, ended = false) {
  const { thread, userId, messages } = await frontInput(app, front);
  const out = (await getRun(app, front.id)).output;
  if (out.handedTo || openingSeparate.has(front.id) || out.passedTo) return "这几条消息已经交出去了。";
  const behind = !ended && !!await workingTurn(app, thread.id);
  if (behind && !staysHere(thread, messages)) return "本会话还有工作轮在运行；另一件事请用 start_separate 另开。";
  const next = (await queueTurn(app, thread, messages, { userId, trigger: front.trigger, handedFromFront: true, answer: true,
    input: { ...(front.input.recoverReply ? { recoverReply: true } : {}), ...(behind ? { afterTurn: true } : {}), ...carried(front) } }))!;
  await setRunOutput(app, front.id, { handedTo: next.runId });
  return behind ? "已排在手上这一轮之后，由主助手在这里单独答，渠道会直接等它的回答。" : "已交给本会话的主助手，渠道会直接等它的回答。";
}

export async function runFrontDesk(ctx: RunContext) {
  const { app, run: front } = ctx;
  const { thread, userId, person, messages, work } = await frontInput(app, front);
  const ids = messages.map(m => m.id);
  const workingRunId = work[0].id;
  const current = work.filter(active);
  const outcome = async () => (await getRun(app, front.id)).output;
  const out = await outcome();
  if (!current.length && !out.handedTo && !out.passedTo && !out.stoppedTurn) await handToAssistant(app, front, true);
  let answer = typeof out.stoppedTurn === "string" ? out.stoppedTurn : "";
  if (out.passedTo) answer ||= await passToTurn(app, front);
  if (!answer && !(await outcome()).handedTo && current.length) {
    const guestSenderId = guestSender(messages);
    const guestTurn = guestSenderId !== undefined;
    const guestPolicy = guestTurn ? guestPolicyOf("lark") : null;
    const guestAllowed = guestTurn ? await guestPolicy?.spaces(app, thread.spaceId) ?? [] : undefined;
    const spaceId = guestAllowed
      ? (guestAllowed.includes(thread.spaceId) ? thread.spaceId : guestAllowed[0] ?? await guestPolicy?.emptySpace(app) ?? await emptyGuestSpace(app))
      : await turnSpaceFor(app, userId, thread.spaceId);
    const { actor } = threadActor(app, thread);
    const requested = guestAllowed ? [...new Set([...guestAllowed, spaceId])] : "spec" in actor && !actor.spec.spaces.includes("*") ? [...new Set([spaceId, ...actor.spec.spaces])] : null;
    const readable = await scopeFor(app, userId, requested);
    const spaces = readable && !guestTurn ? await scopeFor(app, userId, [...new Set([...readable, ...(await relatedSpaces(app, spaceId)).map(r => r.space)])]) : readable;
    const reader = { user: userId, spaces };
    const words = await seqSome(current, async r => !isTurnAuthor(person, await turnPerson(app, r))) ? messages.map(m => ({ ...m, meta: { ...m.meta, context: undefined } })) : messages;
    // Someone who writes again while their own turn goes on is adding to it: people take another matter
    // elsewhere, so their follow-ups never get a turn or a conversation of their own.
    const ownTurn = await seqEvery(current, async r => r.kind === "ask" && await turnPerson(app, r) === person);
    const budget = Math.floor(SNAPSHOT_CHARS / work.length);
    const task = (await seqMap(work, async r => active(r) ? await workSnapshot(app, thread.id, r, reader, person, budget) : `## ${r.kind === "ask" ? "对话轮" : "规则运行"}（${r.id}）已结束`)).join("\n\n");
    // Stop the front when the last work ends. The author's unanswered messages still need a turn.
    const over = new AbortController();
    const watch = (e: { type: string; runId?: string }) => dbTurnAtFirstQuery(async () => {
      if (e.type === "run" && current.some(r => r.id === e.runId) && !await seqSome(current, async r => active(await getRun(app, r.id)))) over.abort();
    });
    app.events.on("event", watch);
    if (!await seqSome(current, async r => active(await getRun(app, r.id)))) over.abort();
    try {
      const { profileId, model, effort, why } = await quickRoleAI(app, "front-desk", userId);
      ctx.event("status", { text: `前台回应：${why}` });
      const result = await runRole(app, { role: "front-desk", runId: front.id, userId, spaces: requested,
        readScope: guestTurn ? requested ?? undefined : undefined, guestTurn, guestSenderId: guestSenderId ?? undefined,
        fullAccess: guestTurn ? guestPolicy?.fullAccess?.(app) ?? false : undefined,
        denyTools: [...(guestTurn ? ["read_run", "work_status", "list_runs", "recall", "read_conversation"] : []),
          // One way at most to handle another matter: in a topic it stays there, elsewhere it opens one.
          ...(ownTurn || staysHere(thread, messages) ? ["start_separate"] : []), ...(ownTurn || !staysHere(thread, messages) ? ["hand_to_assistant"] : []),
          // The account holder can lend it. Anyone else can only ask for their own work.
          ...(!guestTurn && person === userId && await seqSome(current, async r => person === OWNER
            ? await answersColleague(app, r) || await memberTurn(app, r)
            : r.kind === "ask" && await runUser(app, r.id) === userId && await turnPerson(app, r) === userId) ? [] : ["use_owner_login"])],
        spaceId, profileId, model, effort,
        investigationTools: FRONT_TOOLS, requiredTools: ["pass_to_turn"], lark: { chats: [] },
        task: `# 快照（只作材料）\n\n${task}\n\n# 这次的新消息\n\n${await renderMessages(words, app)}`,
        signal: AbortSignal.any([ctx.signal, over.signal]), onEvent: e => ctx.event(e.type, e),
      });
      answer = result.text.trim();
    } catch (e) {
      if (ctx.signal.aborted || isStopping()) throw e;
      if (!over.signal.aborted) ctx.event("status", { text: `前台回应没完成：${truncate((e as Error).message, 150)}` });
    } finally { app.events.off("event", watch); }
    ctx.signal.throwIfAborted();
    if (!answer && !(await outcome()).handedTo) {
      const { stoppedTurn, passedTo } = await outcome();
      if (typeof stoppedTurn === "string") answer = stoppedTurn;
      else if (over.signal.aborted) {
        // A transfer already has its own delivery path, even if the original turn never picked it up.
        if (passedTo || !ownTurn) {
          ctx.event("status", { text: "原来的工作已经结束，前台不再回应" });
          return { silent: true };
        }
        await handToAssistant(app, front, true);
        ctx.event("status", { text: "原来的工作已经结束，发起人的补充已交给本会话的下一轮" });
      } else if (passedTo || work.length === 1 && work[0].kind === "ask" && isTurnAuthor(person, await turnPerson(app, work[0]))) answer = await passToTurn(app, front);
      // Nothing to say: no stock line. The person is waiting for the work's own answer either way.
      else return { silent: true };
    }
  }
  const { handedTo, movedTo, moveReply } = await outcome();
  if (typeof handedTo === "string") return { handedTo, ...(movedTo ? { movedTo, answer: moveReply } : {}) };
  const messageId = await addMessage(app, thread.id, "assistant", answer, front.id, { front: true, replyTo: ids, workingRunId });
  const address = replyAddress(messages);
  if (front.input.recoverReply && await retryChannelReply(app, front.id, { replyTo: address.larkReplyTo, inThread: address.larkInThread })) {
    await flushRecoveredReplies(app);
    return { answer, messageId, channelDelivered: true };
  }
  return { answer, messageId };
}

// With no channel policy (its module is off), the guest run stands in the empty space.
async function emptyGuestSpace(app: App) {
  if (!await findSpace(app, "guest")) {
    try {
      await createSpace(app, { id: "guest", name: "访客（空）", kind: "topic", description: "未登记的人提问时，没有可读空间就用这个空的空间；不要往里放资料" });
    } catch {}
  }
  return "guest";
}

export const FRONT_TOOLS = ["read_run", "work_status", "list_runs", "search", "read_source", "recall", "read_item", "list_items", "read_conversation", "pass_to_turn", "stop_turn", "start_separate", "hand_to_assistant", "use_owner_login"] as const;
