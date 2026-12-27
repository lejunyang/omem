import { seqSome } from "../../core/seq.ts";
import { longTasksActive, requireLongTasks } from "./state.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import type { App } from "../../core/app.ts";
import { one, withinTx } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { answerAsk, createAsk, getAsk } from "../../kernel/asks/asks.ts";
import { routeCodeQuestion } from "../coding/code-questions.ts";
import { getLongTask, longTaskInThread, type LongTask } from "./long-tasks.ts";
import { OPTION_LABEL_MAX, fieldsText } from "../../kernel/asks/ui-blocks.ts";
import { createRun, getRun, runUser } from "../../kernel/agent/run/runs.ts";
import { delegatesInSandbox, delegationBlocked } from "../../kernel/identity/permissions.ts";
import { followCodePlan } from "../coding/code-auto-follow.ts";
import { recordedAutoFollow } from "./auto-follow.ts";
import { supervisorHours, supervisorRounds, wakeSupervisor } from "./supervisor.ts";

/** Helpers and review runs inherit the work of their parent. A continuation belongs to its original delegation. */
export async function longTaskForRun(app: App, runId: string | null): Promise<LongTask | null> {
  const origin = runId;
  const owned = async (task: LongTask) => task.userId === await runUser(app, origin) ? task : null;
  const seen = new Set<string>();
  while (runId && !seen.has(runId)) {
    seen.add(runId);
    const row: { kind: string; input: string; parent_id: string | null } | undefined = await one(app.db, "select kind,input,parent_id from runs where id=?", runId);
    if (!row) break;
    const input = JSON.parse(row.input);
    if (input.longTaskId) return owned(await getLongTask(app, input.longTaskId));
    const adopted = row.kind === "code" ? await recordedAutoFollow(app, "code", input.continueFrom ?? runId)
      : input.agentWorkId ? await recordedAutoFollow(app, "agentWork", input.agentWorkId) : null;
    if (adopted) return owned(adopted);
    // A study's fix delegations carry the study's item: they belong to the study's follow-up, not one each.
    const study = row.kind === "code" && typeof input.itemId === "string" ? await recordedAutoFollow(app, "study", input.itemId) : null;
    if (study) return owned(study);
    const thread = input.threadId ?? input.conversationId;
    const task = thread && await longTaskInThread(app, thread);
    if (task) return owned(task);
    runId = input.continueFrom ?? input.codeRunId ?? row.parent_id;
  }
  return null;
}

export async function workBudgetStop(app: App, task: LongTask, rootId?: string): Promise<string | null> {
  if (task.status !== "active") return "长任务当前未在推进，先查看任务状态";
  if (await supervisorHours(app, task) >= task.budget.hours) return `长任务已用完 ${task.budget.hours} 小时的工作时长，需要本人加预算`;
  const used = await supervisorRounds(app, task, rootId);
  if (used.total >= task.budget.codeRounds) return `长任务已用完 ${task.budget.codeRounds} 个工作轮次，需要本人加预算`;
  if (used.local >= app.config.agents.autoAdvance.codeRoundsMax) return "本次交办已达单个交办的编码轮次上限";
  return null;
}

type CodeRoundRequest = Omit<Parameters<typeof createRun>[1], "kind" | "userId"> & { kind: "code"; userId: string };

/** Count and enqueue under one write lock, including the first round and retries. */
export async function createCodeRound(app: App, request: CodeRoundRequest) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  return withinTx(app.db, async () => {
    const { userId } = request;
    if (!userId) throw new HttpError(400, "编码交办需要指定用户");
    const input = request.input ?? {};
    const root = typeof input.continueFrom === "string" ? input.continueFrom : undefined;
    if (root && await runUser(app, root) !== userId) throw new HttpError(403, "编码续轮与原交办必须属于同一用户");
    const task = typeof input.longTaskId === "string" ? await getLongTask(app, input.longTaskId)
      : await longTaskForRun(app, root ?? (typeof input.fromReview === "string" ? input.fromReview : request.parentId ?? null));
    if (task) {
      if (userId !== task.userId) throw new HttpError(403, "编码运行与长任务必须属于同一用户");
      if (request.parentId && await one(app.db, `select 1 from runs where id=? and kind='supervise' and json_extract(output,'$.supervisorReport') is not null`, request.parentId))
        throw new HttpError(409, "助手已交本轮报告，不能再派活");
      if (!input.branches) {
        const stop = await workBudgetStop(app, task, root ?? (typeof input.retryOf === "string" ? input.retryOf : undefined));
        if (stop) throw new HttpError(409, stop);
      }
    }
    // Where it runs is settled as the work starts, by what its person delegates with. Later rounds keep it, and so does
    // what carries `executor` over from the work it goes on with (a retry, a CI fix), also from before there was one.
    const executor = root ? (await getRun(app, root)).input.executor : "executor" in input ? input.executor : await delegatesInSandbox(app, userId) ? "sandbox" : "host";
    const blocked = !root && executor === "sandbox" && await delegationBlocked(app, userId);
    if (blocked) throw new HttpError(403, blocked);
    // Adopted rounds keep their original chain. Detaching the source restores its normal routing.
    const adopted = root && task?.sourceKind === "code" && task.sourceId === root;
    const round = await createRun(app, {
      ...request, kind: "code", userId,
      input: { ...input, ...(task && !adopted && { longTaskId: task.id }), executor },
    });
    if (!task && !root && !input.branches) await followCodePlan(app, round.id);
    return round;
  });
}

export async function signalCodeWork(app: App, runId: string, note: string, drift = false) {
  if (!longTasksActive()) return null;
  const task = await longTaskForRun(app, runId);
  if (task) await wakeSupervisor(app, task.id, `交办 ${runId} · ${note}`, { immediate: drift, drift });
  return task?.id ?? null;
}

/** A verbatim brief/supplement entry, or a run of this task that contains the cited observation. */
export async function checkSupervisorBasis(app: App, caller: string | null, target: string, basis?: string) {
  requireLongTasks();
  const task = await longTaskForRun(app, caller);
  if (!task || task.id !== (await longTaskForRun(app, target))?.id) throw new HttpError(403, "只能调整自己长任务的交办");
  if (task.status !== "active") throw new HttpError(409, "只有推进中的长任务可以调整交办");
  if (await one(app.db, "select 1 from runs where id=? and json_extract(output,'$.supervisorReport') is not null", caller))
    throw new HttpError(409, "助手已交本轮报告，不能再调整交办");
  const text = basis?.trim();
  const entries = [task.goal, ...Object.values(task.brief).flat(), ...task.supplements.map(s => s.text)];
  if (text && entries.some(line => typeof line === "string" && line.trim() && text.includes(line.trim()))) return;
  const ids = text?.match(/\br[0-9a-z]{19}\b/g) ?? [];
  if (await seqSome(ids, async id => (await longTaskForRun(app, id))?.id === task.id)) return;
  throw new HttpError(400, "basis 要引用任务书的一条原文、本人补充的原话或本任务的运行 ID。需要改目标或范围时请在报告中问本人");
}

export async function createWorkerAsk(app: App, input: Parameters<typeof createAsk>[1]) {
  return withinTx(app.db, async () => {
    const supervisor = longTasksActive() ? await longTaskForRun(app, input.runId) : null;
    if (!supervisor || supervisor.status === "ended" || supervisor.status === "done")
      return await routeCodeQuestion(app, input) ?? await createAsk(app, input);
    if ((input.kind && input.kind !== "question") || (input.context?.handler && input.context.handler !== "review-escalation"))
      throw new HttpError(400, "只有工作者的问题和评审分歧可以交给助手跟进");
    const ask = await createAsk(app, { ...input, context: { ...input.context, supervisorTaskId: supervisor.id, notificationOnly: true } });
    const choices = ask.options.map(option => option.label).join(" / ");
    const fields = ask.ui?.fields?.length ? fieldsText(ask.ui.fields) : "";
    await wakeSupervisor(app, supervisor.id, [`运行 ${ask.runId} 的问题 ${ask.id}`, ask.question, choices, fields].filter(Boolean).join("\n"));
    return ask;
  });
}

/** A follow-up's answer that names a way to settle the task rather than what to redo. */
const SETTLE_WORDS: Record<string, "later" | "skip"> = {
  later: "later", defer: "later", "以后再做": "later", "留到以后": "later", "稍后再做": "later",
  skip: "skip", wontdo: "skip", "不做": "skip", "跳过": "skip",
};
const settleWord = (answer: string) => SETTLE_WORDS[answer.trim().replace(/[。.!！]+$/u, "").toLowerCase()];

/**
 * Only the question routed by the host (never approvals or another task's asks) may be answered here. A follow-up's
 * answer to a task question is what to redo, unless it is “later” / “skip”: then the task is set aside or dropped,
 * with `basis` as the reason (it used to become “redo, with the instruction ‘later’”).
 */
export async function answerWorkerQuestion(app: App, taskId: string, questionId: string, answer: string, ownerId?: string, basis?: string) {
  requireLongTasks();
  const taskQuestion = /^task:(\d+):(.+)$/.exec(questionId);
  if (taskQuestion) {
    const { answerTask, settleTask } = await import("../coding/code-loop.ts");
    const { getTask } = await import("../coding/tasks/code-tasks.ts");
    const row = await one<{ work_id: string; seq: number }>(app.db, "select work_id,seq from code_tasks where id=?", Number(taskQuestion[1]));
    if (!row || (await longTaskForRun(app, row.work_id))?.id !== taskId) throw new HttpError(404, "这个长任务没有该修改项");
    const task = await getTask(app, row.work_id, row.seq);
    if (task.origin.questionId !== taskQuestion[2]) throw new HttpError(409, "修改项或问题已经变化，请重新核对");
    const action = ownerId ? undefined : settleWord(answer);
    const text = action ? (basis?.trim() || answer.trim()) : answer.trim();
    if (task.state !== "assistant") {
      const verb = { later: "以后再做", skip: "不做", retry: "重做" }[action ?? "retry"];
      if (!ownerId && task.notes.some(n => n.by === "supervisor" && n.text === `${verb}：${text}`)) return;
      throw new HttpError(409, "修改项已经处理");
    }
    if (!answer.trim()) throw new HttpError(400, "回答不能为空");
    if (ownerId) await answerTask(app, row.work_id, row.seq, { choice: answer.trim() }, ownerId);
    else await settleTask(app, row.work_id, row.seq, { action: action ?? "retry", text, ownerWords: false }, "supervisor");
    return;
  }
  const routed = await one(app.db, `select 1 from asks where id=? and kind='question' and json_extract(context,'$.supervisorTaskId')=?`, questionId, taskId);
  if (!routed) throw new HttpError(404, "这个问题不在本任务的跟进清单里");
  const ask = await getAsk(app, questionId);
  if (ask.status === "answered" && ask.answer === answer.trim()) return;
  const said = answer.trim();
  let choice = ask.options.findIndex(option => option.label.trim() === said);
  // A long option is cut for the card. The follow-up read the whole sentence in the question and may write that back.
  if (choice < 0) {
    const cut = ask.options.flatMap((option, i) => option.label.length >= OPTION_LABEL_MAX - 1 && said.startsWith(option.label.trim()) ? [i] : []);
    if (cut.length === 1) choice = cut[0];
  }
  await answerAsk(app, questionId, { by: ownerId && (ask.handler?.startsWith("study-") || ask.handler === "flow-stage") ? ownerId : "supervisor", ...(choice < 0 ? { text: answer } : { choice }) });
}
