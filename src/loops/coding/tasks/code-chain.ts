import { seqFilter, seqFind, seqMap, seqSome } from "../../../core/seq.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { workBudgetStop, createCodeRound, longTaskForRun, signalCodeWork } from "../../supervise/supervisor-code.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx, tx } from "../../../core/db.ts";
import { HttpError, newId, now, truncate } from "../../../core/util.ts";
import { createThread, getThread } from "../../../kernel/agent/session/threads.ts";
import { turnSpaceFor } from "../../../core/users.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";
import { createRun, getRun, requeueRun, runUser, setRunOutput, updateQueuedRun } from "../../../kernel/agent/run/runs.ts";
import { requireCodeUser } from "../review-decisions.ts";
import { missingReview, reviewBusy } from "../review/required.ts";
import { reviewingRounds, rounds } from "../branch/worktrees.ts";
import { refreshWork, workForChild } from "../../../context/work/agent-work.ts";
import { homeOf, moveHome } from "../../../kernel/agent/host/home.ts";
import { addCodeNote, markNotesDelivered, notesText, pendingNotes, roundStage, type RoundReview } from "../code-steer.ts";
import { cancelHostAsks, conversationOfRun, getAsk, ROUND_ASKS } from "../../../kernel/asks/asks.ts";
import { fieldsText } from "../../../kernel/asks/ui-blocks.ts";
import { goalText, isTaskWork, listTasks, POLISH_STAGES, workOwner, waitingText, workRootOf, workState } from "./code-tasks.ts";
import { anchorAnswer } from "../../../context/sources/links/cite-anchors.ts";

/**
 * A delegated coding run reports back to the conversation that requested it, and keeps going
 * by itself while the reviewer asks for changes. Rounds share one chain keyed by the original
 * ask run, so they reuse the same coding Agent session (its cwd), the same worktrees and the
 * same progress message instead of stopping after the first round.
 */

export type CodeChain = {
  /** Ask run that started the delegation; rounds of one request share it. */
  askRunId: string;
  /** The coordinating run belongs to another user. This work reports in its own private thread. */
  separate?: boolean;
  /** Conversation the original request came from (the assistant reports here). */
  conversationId: string;
  /** Feishu thread key (chatId or chatId#topic) the progress message belongs to. */
  larkKey: string | null;
  /** The one progress card message for the whole chain, updated as rounds run. */
  larkMessageId: string | null;
  /** owner / budget / paused: a task-driven delegation waits for answers, ran out of rounds, or was paused (code-loop.ts). */
  waitReason?: "auto-limit" | "review" | "no-changes" | "failed" | "plan" | "not-converging" | "stalemate" | "escalated" | "stopped" | "owner" | "assistant" | "budget" | "paused" | "polishing";
  round: number;
  rounds: string[];
  /** The last coding run id; its Agent session is resumed on the next round. */
  lastCodeRunId: string | null;
  /** Set when the owner is asked what to do; no further automatic rounds while pending. */
  awaitingUser: boolean;
  /** Automatic round limit the review plan set (a task budget, a delegation reviewed once); the config default otherwise. */
  maxRounds?: number;
};

/** Keep the work and its checkout, without sending a member's result back into another user's thread. */
async function separateChain(app: App, r: Run, existing?: CodeChain) {
  if (r.kind !== "code") return null;
  return withinTx(app.db, async () => {
    const rootId = existing?.rounds[0] ?? r.id;
    const root = await getRun(app, rootId);
    const previous = (root.output.codeChain as CodeChain | undefined) ?? existing;
    const userId = await runUser(app, r.id);
    const rounds = previous?.rounds ?? [root.id];
    if (await seqSome(rounds, async id => await runUser(app, id) !== userId)) return null;
    if (previous?.separate) return previous;
    const thread = await createThread(app, { spaceId: await turnSpaceFor(app, userId, root.spaceId!), userId, channel: "web", title: root.title });
    const chain: CodeChain = {
      round: 1, rounds, lastCodeRunId: root.id, awaitingUser: false, ...previous,
      separate: true, askRunId: root.id, conversationId: thread.id, larkKey: null, larkMessageId: null,
    };
    await saveCodeChain(app, chain, ...rounds);
    return chain;
  });
}

/** Load the chain a coding run belongs to, building the first round from its parent ask. */
export async function codeChainFor(app: App, run: Run): Promise<CodeChain | null> {
  const existing = (run.output as { codeChain?: CodeChain } | null)?.codeChain;
  if (existing) {
    const user = await runUser(app, run.id);
    if (await runUser(app, existing.rounds[0]) !== user) return null;
    return await runUser(app, existing.askRunId) === user ? existing : await separateChain(app, run, existing);
  }
  if (!run.parentId) return null;
  const parent = await one<{ input: string; output: string | null }>(app.db, "select input, output from runs where id = ?", run.parentId);
  if (!parent) return null;
  const conversationId = (JSON.parse(parent.input) as { conversationId?: string }).conversationId ?? (run.input.longTaskId ? (await longTaskForRun(app, run.id))?.threadId : undefined);
  const prev = parent.output ? (JSON.parse(parent.output) as { codeChain?: CodeChain }).codeChain : undefined;
  if (!conversationId && !prev) return null;
  if (await runUser(app, run.id) !== await runUser(app, run.parentId)) return separateChain(app, run);
  // The parent may carry no conversation of its own and only the chain (a delegation started after a push, on
  // the delegation it follows): the chain's conversation is the one to look at then.
  const larkKey = prev?.larkKey ?? await (async () => {
    const t = await getThread(app, conversationId ?? prev!.conversationId);
    return t?.channel === "lark" || t?.channel.startsWith("lark:") ? (t.settings.lastTopicId && t.key ? `${t.key.split("#")[0]}#${t.settings.lastTopicId}` : t.key ?? null) : null;
  })();
  const chain: CodeChain = {
    askRunId: run.input.longTaskId ? run.id : run.parentId,
    conversationId: conversationId ?? prev!.conversationId,
    larkKey,
    larkMessageId: prev?.larkMessageId ?? null,
    round: (run.input as { round?: number }).round ?? 1,
    rounds: [run.id],
    lastCodeRunId: run.id,
    awaitingUser: false,
  };
  await saveCodeChain(app, chain, run.id, chain.askRunId);
  return chain;
}

/** Keep the chain on the ask run and every coding round, so a restart or any round finds it. */
export async function saveCodeChain(app: App, chain: CodeChain, ...runIds: string[]) {
  for (const id of new Set(runIds)) {
    await run(app.db, "update runs set output=json_set(coalesce(output,'{}'),'$.codeChain',json(?)) where id=?", JSON.stringify(chain), id);
  }
}

/** No coding or sync has started. Keep the original run, including its checkout, scope and first-round decisions. */
export async function retryCheckout(app: App, id: string, userId: string) {
  return withinTx(app.db, async () => {
    const r = await getRun(app, id);
    await requireCodeUser(app, r, userId);
    if ((r.status !== "failed" && r.status !== "cancelled") || !r.output.checkoutPending || r.input.continueFrom ||
        r.output.appliedAt || r.output.discardedAt || r.output.supersededBy || r.output.activeBranchSync ||
        (await rounds(app, id)).length !== 1 || (await reviewingRounds(app)).has(id))
      throw new HttpError(409, "交办已结束或已有其他轮次，不能重试首轮检出");
    const task = await longTaskForRun(app, id);
    if (r.input.longTaskId && !task) throw new HttpError(403, "编码运行与长任务必须属于同一用户");
    if (task && !r.input.branches) {
      const stop = await workBudgetStop(app, task, id);
      if (stop) throw new HttpError(409, stop);
    }
    if (r.output.codeChain) {
      const chain = await codeChainFor(app, r);
      if (!chain || chain.lastCodeRunId !== id || chain.rounds.length !== 1 || chain.rounds[0] !== id)
        throw new HttpError(409, "交办已有其他轮次，请查看最新一轮");
      await saveCodeChain(app, { ...chain, awaitingUser: false, waitReason: undefined }, id, chain.askRunId);
    }
    const reset = { stoppedByOwner: undefined, stoppedBySupervisor: undefined, codeResultMessageId: undefined, codeResultHandedOff: undefined };
    if (!await requeueRun(app, id, reset, r.status)) throw new HttpError(409, "上一轮仍在收尾，请稍后再试");
    return getRun(app, id);
  });
}

/** Rounds a coding delegation runs before the reviewer's requests wait for the owner (config agents.autoAdvance.codeRounds). */
export const maxCodeRounds = (app: App, chain?: CodeChain | null) => chain?.maxRounds ?? app.config.agents.autoAdvance.codeRounds;

/**
 * Queue another coding round in the same chain: same repositories and check commands, the same
 * worktrees (continueFrom) and the same coding Agent session (resumeSessionId), with the
 * reviewer's change request as its task. Returns null while waiting for the owner.
 */
export async function queueNextCodeRound(
  app: App,
  chain: CodeChain,
  task: string,
  opts: { resumeSessionId?: string; manual?: boolean; handOffBy?: string; execution?: Execution; reviewExecution?: Execution; reviewExecutions?: Record<string, Execution>; reviewOnly?: string[]; roundReview?: RoundReview; extraInput?: Record<string, unknown>; afterSyncStop?: { maxRounds: number } } = {},
): Promise<{ run: Run; chain: CodeChain; handedOff?: true } | null> {
  if (!moduleEnabled("coding")) return null;
  // Round 1 + automatic continuations up to maxCodeRounds; further rounds need continue_code_run.
  // Reload under a write lock: stale callers and separate MCP processes cannot queue duplicates.
  const expectedLastRunId = chain.lastCodeRunId;
  return withinTx(app.db, async () => {
    chain = ((await getRun(app, chain.rounds[0])).output.codeChain as CodeChain | undefined) ?? chain;
    const current = await getRun(app, chain.lastCodeRunId!);
    const root = String(current.input.continueFrom ?? current.id);
    if (await one(app.db, "select key from kv where key = :key and case when key = :key then cast(value as integer) end >= :cutoff", { key: `improve-lock:${root}`, cutoff: Date.now() - 45 * 60000 }))
      throw new HttpError(409, "宿主正在度量或回退这次交办，结束后再续轮");
    if (await seqSome(chain.rounds, async (id) => { const out = (await getRun(app, id)).output; return out.appliedAt || out.discardedAt; }))
      throw new HttpError(409, "原交办已应用或丢弃，工作区已释放，不能续轮");
    if (opts.manual && ["queued", "running"].includes(current.status)) {
      if (opts.handOffBy && ["queued", "coding"].includes(roundStage(current))) {
        await addCodeNote(app, current.id, task, opts.handOffBy);
        return { run: current, chain, handedOff: true };
      }
      throw new HttpError(409, `第 ${chain.round} 轮 ${current.id} 仍为 ${current.status}，不能重复启动`);
    }
    if (!opts.manual && ((!opts.afterSyncStop && chain.awaitingUser) || chain.round >= (opts.afterSyncStop?.maxRounds ?? maxCodeRounds(app, chain)))) return null;
    if (!opts.manual && current.id !== expectedLastRunId) return null;
    if (!opts.manual && current.status !== "running" && current.status !== "done") return null;
    const last = await one<{ space_id: string | null; input: string }>(app.db, "select space_id, input from runs where id = ?", chain.lastCodeRunId!);
    if (!last) return null;
    const input = JSON.parse(last.input) as { execution?: Execution; reviewExecution?: Execution; reviewExecutions?: Record<string, Execution>; task: string; checkCommand?: string; repos?: string[]; checks?: Record<string, string>; reviewChecks?: string[]; roundReview?: RoundReview; readSpaces?: string[]; itemId?: string; contextItemId?: string; fromReview?: string; taskMode?: boolean };
    const supervisor = !opts.manual && await longTaskForRun(app, current.id);
    if (supervisor) {
      const stop = await workBudgetStop(app, supervisor, root);
      if (stop) {
        await signalCodeWork(app, root, stop);
        return null;
      }
    }
    // What the owner added while the last round ran and nobody delivered yet goes with this round's task.
    const notes = await pendingNotes(app, chain.lastCodeRunId!);
    const roundNotes = notes.length ? notesText(notes, app.config.timezone) : null;
    if (notes.length) {
      task = `${task}\n\n${notesText(notes, app.config.timezone)}`;
      await markNotesDelivered(app, chain.lastCodeRunId!, notes);
    }
    const next: CodeChain = { ...chain, ...(opts.afterSyncStop ? { maxRounds: opts.afterSyncStop.maxRounds } : {}), round: chain.round + 1, awaitingUser: false, waitReason: undefined, rounds: [...chain.rounds] };
    const r = await createCodeRound(app, {
      kind: "code",
      spaceId: last.space_id,
      title: `交办第 ${next.round} 轮：${task.split("\n")[0].slice(0, 60)}`,
      input: {
        task,
        execution: opts.execution ?? input.execution,
        reviewExecution: opts.reviewExecution ?? input.reviewExecution,
        reviewExecutions: { ...(input.reviewExecutions ?? {}), ...(opts.reviewExecutions ?? {}) },
        checkCommand: input.checkCommand,
        repos: input.repos,
        checks: input.checks,
        reviewChecks: input.reviewChecks,
        // The owner's choice for the review (“从简”) holds for the rounds after it until changed.
        roundReview: opts.roundReview ?? input.roundReview,
        readSpaces: input.readSpaces,
        itemId: input.itemId,
        studyFindingId: current.input.studyFindingId,
        contextItemId: input.contextItemId,
        fromReview: input.fromReview,
        // A task-driven round's brief is its tasks, not `task`: the notes go along on their own.
        ...(input.taskMode ? { taskMode: true, ...(roundNotes ? { roundNotes } : {}) } : {}),
        // review-lead named the checks the fixes touch; the others are not re-run this round.
        ...(opts.reviewOnly?.length ? { reviewOnly: opts.reviewOnly } : {}),
        // A retried review still checks out the same branches and stays read-only.
        ...(opts.extraInput?.retryOf ? {
          fromBranches: current.input.fromBranches, branchNames: current.input.branchNames, startCommits: current.input.startCommits,
          branches: current.input.branches, fetch: current.input.fetch, othersWork: current.input.othersWork,
        } : {}),
        // A round of Git work (finishing a stopped sync, moving onto the latest target) says so here.
        ...(opts.extraInput ?? {}),
        continueFrom: chain.rounds[0],
        resumeSessionId: opts.execution && ["profile", "model", "effort"].some((key) => opts.execution?.[key as keyof Execution] !== input.execution?.[key as keyof Execution]) ? undefined : opts.resumeSessionId,
        round: next.round,
      },
      parentId: chain.askRunId,
      userId: await workOwner(app, chain.rounds[0]),
    });
    next.rounds.push(r.id);
    next.lastCodeRunId = r.id;
    await saveCodeChain(app, next, r.id, chain.askRunId, ...chain.rounds);
    // The work moved on: what the earlier rounds asked the owner (plan, result, a stop) is answered.
    for (const id of chain.rounds) await cancelHostAsks(app, id, ROUND_ASKS);
    return { run: r, chain: next };
  });
}

/** No automatic round while waiting for the owner; their answer resumes the chain. */
export async function setChainAwaitingUser(app: App, chain: CodeChain, waiting: boolean) {
  const fresh = (await getRun(app, chain.rounds[0])).output.codeChain as CodeChain | undefined;
  const next = { ...(fresh ?? chain), awaitingUser: waiting };
  await saveCodeChain(app, next, chain.askRunId, ...chain.rounds);
  return next;
}

/** Coding runs of one chain in order. */
export async function codeChainRounds(app: App, askRunId: string): Promise<Run[]> {
  const bound = await one<{ rounds: string | null }>(app.db, `select json_extract(output,'$.codeChain.rounds') rounds
    from runs where id=? and kind='code' and json_extract(output,'$.codeChain.askRunId')=id`, askRunId);
  if (bound?.rounds) return seqMap(JSON.parse(bound.rounds) as string[], id => getRun(app, id));
  const out: Run[] = [];
  const userId = await runUser(app, askRunId);
  const walk = async (id: string, seen: Set<string>) => {
    if (seen.has(id)) return;
    seen.add(id);
    for (const c of await all<{ id: string }>(app.db, "select id from runs where parent_id = ? order by created_at", id)) {
      const r = await getRun(app, c.id);
      if (r.kind === "code" && await runUser(app, r.id) !== userId) continue;
      if (r.kind === "code") out.push(r);
      await walk(c.id, seen);
    }
  };
  await walk(askRunId, new Set());
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// Retries run separately. The old terminal event can arrive while the owner answers, so recheck
// under the same lock as the handoff and again before waking the assistant.
const retryInProgress = (app: App, r: Run) => ["done", "failed"].includes(r.status) && !r.output.verdict && !!r.output.reviewStage && reviewBusy(app, r);

/** A phase recorded on the coding round, also available without reading its full output. */
export const activeReviewStage = (stage: unknown) => ["queued", "checks", "lead", "verify", "plan"].includes(String(stage ?? ""));

/** A confirmed plan or a retry can outlive its coding round. Older plans recorded only a phase.
 * For a retry, check the child run: a stale queued phase must not hide an unfinished review. */
export async function chainReviewProgress(app: App, r: Run): Promise<"reviewing" | "incomplete" | null> {
  if (!["done", "failed"].includes(r.status)) return null;
  if (r.output.verdict) return r.output.verdict === "awaiting-review" ? "incomplete" : null;
  const missing = missingReview(r);
  if (activeReviewStage(r.output.reviewStage) && ((r.status === "done" && !missing) || await retryInProgress(app, r))) return "reviewing";
  return missing?.required.length ? "incomplete" : null;
}

/** Persist user intervention even with no connected bot; no automatic restart of the chain. */
export async function settleCodeChain(app: App, runId: string) {
  const before = await getRun(app, runId);
  if (!before.output.codeChain || !["done", "failed", "cancelled"].includes(before.status)) return;
  await tx(app.db, async () => {
    const r = await getRun(app, runId);
    const chain = await codeChainFor(app, r);
    if (!chain || chain.lastCodeRunId !== r.id || !["done", "failed", "cancelled"].includes(r.status) || await retryInProgress(app, r)) return;
    // The design waits to be confirmed (designs/work.ts): the confirmation is the next step, asked already; nothing to hand off.
    if (r.status === "done" && r.output.verdict === "awaiting-design") return;
    const approved = r.status === "done" && r.output.verdict === "approved";
    // No handoff while the initiator decides whether to retry or waive missing checks.
    if ((r.status === "done" && r.output.verdict === "awaiting-plan") || (r.status !== "cancelled" && r.output.verdict === "awaiting-review")) {
      const next = await setChainAwaitingUser(app, chain, true);
      next.waitReason = r.output.verdict === "awaiting-review" ? "review" : "plan";
      await saveCodeChain(app, next, next.askRunId, ...next.rounds);
      return;
    }
    if (approved) {
      const next = { ...chain, awaitingUser: false, waitReason: undefined };
      await saveCodeChain(app, next, next.askRunId, ...next.rounds);
    } else {
      const next = await setChainAwaitingUser(app, chain, true);
      next.waitReason = r.output.stoppedByOwner || r.output.stoppedBySupervisor ? "stopped" : r.status !== "done" ? "failed" : r.output.verdict === "no-changes" ? "no-changes" : (r.output.reviewStop as CodeChain["waitReason"]) ?? (chain.round >= maxCodeRounds(app, chain) ? "auto-limit" : "review");
      await saveCodeChain(app, next, next.askRunId, ...next.rounds);
    }
    // The originating assistant can consume the result on its next turn. Do not wake a
    // tool-enabled assistant here: that would bypass the automatic round budget.
    if (!r.output.codeResultMessageId) {
      const messageId = newId("msg");
      // Internal handoff is a conversation record backed by this run; it is not a
      // new user source and does not invoke source indexing inside this transaction.
      const branchReview = !!(r.input as { branches?: unknown }).branches;
      // Someone else's branch (code.ts isOthersReview): said by the review's starter, else told from the commits.
      const othersReview = branchReview && !!((r.input as { othersWork?: boolean }).othersWork ?? r.output.othersWork);
      const taskWork = await isTaskWork(app, r.id);
      const rootId = chain.rounds[0];
      const conflict = r.output.syncConflict as CodeSyncConflict[] | undefined;
      const sync = r.output.verdict === "sync-conflict" && conflict?.length ? syncConflictText(r.id, conflict) : "";
      const questions = await codeQuestionsText(app, await pendingCodeQuestions(app, rootId));
      const next = approved || sync ? "" : branchReview ? (othersReview ? "这是别人的分支，评审只出结论，没有卡片问本人：用几句话把结论和最要紧的几个问题告诉本人（这些是给作者改的），不要提议在这条分支上修改。" : "只有评审意见，没有改动；本人要按意见修改时用 delegate_code 传 from_branch 基于该分支交办。") : taskWork ? await stopText(app, await workRootOf(app, r.id), r) : "等待本人处理；明确继续时用 continue_code_run 复用原任务。";
      const waiting = taskWork ? [await goalText(app, rootId), await waitingText(app, rootId)].filter(Boolean).join("\n\n") : "";
      const text = [`${branchReview ? `分支评审 ${r.id}` : `编码交办第 ${chain.round} 轮 ${r.id}`} 已结束：${r.status}${r.output.verdict ? `（${r.output.verdict}）` : ""}。${next}`, sync, questions, String(r.output.review ?? r.output.coderSummary ?? "").slice(0, 12000), waiting].filter(Boolean).join("\n\n");
      const to = await reportConversation(app, chain, r);
      await run(app.db, "insert into messages(id,conversation_id,role,text,run_id,meta,created_at) values(?,?,?,?,?,?,?)",
        messageId, to, "assistant", text, r.id, JSON.stringify({ codeResult: r.id, record: true }), now());
      await anchorAnswer(app, messageId);
      await run(app.db, "update conversations set updated_at=? where id=?", now(), to);
      await setRunOutput(app, r.id, { codeResultMessageId: messageId });
    }
  });
}

/** Bookkeeping must never change a run's outcome or interrupt terminal event delivery. */
export async function trySettleCodeChain(app: App, runId: string): Promise<boolean> {
  try {
    await settleCodeChain(app, runId);
  } catch (error) {
    console.warn(`[omem] 编码交办收尾失败 ${runId}：${error instanceof Error ? error.name : "Error"}`);
    return false;
  }
  try {
    await withinTx(app.db, () => wakeAssistantForCodeResult(app, runId));
  } catch (error) {
    console.warn(`[omem] 编码交办结果交给主助手失败 ${runId}：${(error as Error).message}`);
  }
  return true;
}

/** Tools the assistant does not get when it is woken by a coding result: no new rounds behind the owner's back. */
export const CODE_HANDOFF_DENY = ["delegate_code", "review_branch", "continue_code_run", "apply_code_run", "code_branch", "clean_code_runs", "set_code_workspaces", "code_git_action", "code_ci"];

/**
 * Why a task-driven delegation stopped and who it waits on, said by the host for the assistant's
 * turn: the one limit that stopped it (and the setting behind it), or the party the rest waits on.
 */
async function stopText(app: App, rootId: string, r: Run): Promise<string> {
  const w = await workState(app, rootId);
  const tasks = await listTasks(app, rootId);
  const mine = tasks.filter((t) => t.state === "assistant").length;
  const owner = tasks.filter((t) => t.state === "owner").length;
  const left = tasks.filter((t) => t.state === "todo").length;
  const stop = String(r.output.reviewStop ?? w.paused ?? "");
  const why = r.status !== "done" ? `这一轮${r.status === "failed" ? `失败了（${String(r.error ?? "").slice(0, 300)}）` : "被停下了"}，宿主不会自己重开。`
    : stop === "budget" ? `${w.stopWhy ?? `自动推进的 ${w.until} 轮用完了`}，宿主停下来等本人（还有 ${left} 项待做）。估的轮数用完后，一轮有进展宿主会自己接着做；停下是因为本人定了轮数（交办时的 max_rounds）、这一轮没做完任何一项，或连着做的轮数到了上限（设置 → 推进工作 → 自动推进的“编码交办自动改到第几轮”）。只有本人说继续才再推进一份（${w.budget} 轮）。`
    : stop === "not-converging" ? "最近三次阶段评审要改的问题没有减少，宿主暂停了交办：要本人看一下方案。"
    : stop === "polishing" ? `需求早就做完了，之后 ${POLISH_STAGES} 次阶段评审每次都在提新问题（还剩 ${left} 项），宿主暂停了交办。逐项看剩下的：和原来要的无关、只在现在的用法碰不到的情况下出现的，用 settle_code_task 的 later 记成以后再做；真影响需求的留着。然后告诉本人现在能用什么、你建议先交付还是再改几项。`
    : stop === "paused" || w.paused === "owner" ? "本人暂停了交办。"
    : stop === "assistant" ? "能做的修改项都做完了，剩下的等你处理（下面列着），没有要本人决定的。"
    : stop === "owner" ? "能做的修改项都做完了，剩下的在等本人决定（卡片已经发给本人）。"
    : "";
  const who = [mine ? `${mine} 项等你处理` : "", owner ? `${owner} 项等本人决定` : ""].filter(Boolean).join("，");
  return `${why}${who ? `现在：${who}。` : ""}`;
}

/** The ask run that already takes the assistant's turn for this work (queued or running), if any. */
async function assistantTurnFor(app: App, rootId: string) {
  const waiting = await all<{ id: string; status: string }>(app.db, "select id, status from runs where kind = 'ask' and status in ('queued', 'running') and json_extract(input, '$.handoff.workId') = ? order by created_at desc", rootId);
  if (!waiting.length) return;
  const userId = await runUser(app, rootId);
  return seqFind(waiting, async turn => await runUser(app, turn.id) === userId);
}

/**
 * Where the work reports to the owner now: the conversation they last steered it from (followOwner),
 * else the topic it was moved to, else the one it was asked from. Results, handoffs to the assistant
 * and cards all go there; the Feishu progress card stays where it was posted.
 */
export async function reportConversation(app: App, chain: CodeChain, r?: Run) {
  if (chain.separate) return chain.conversationId;
  const home = chain.askRunId ? await homeOf(app, chain.askRunId) : null;
  if (home && home.movedAt !== undefined) return home.conversationId;
  const work = (r ? await workForChild(app, r) : null) ?? (chain.askRunId ? await refreshWork(app, chain.askRunId) : null);
  return work?.workConversationId ?? chain.conversationId;
}

/** A conversational delegation that is still handled by its originating assistant, not a long task. */
export async function codeAssistantFor(app: App, r: Run) {
  if (r.kind !== "code" || r.input.branches || r.input.manual || r.input.peerCoder) return null;
  const chain = r.output.codeChain as CodeChain | undefined;
  const rootId = chain?.rounds[0];
  if (!chain || !rootId || !chain.rounds.includes(r.id)) return null;
  const root = rootId === r.id ? r : await getRun(app, rootId);
  if (root.input.manual || await longTaskForRun(app, r.id)) return null;
  const origin = await one<{ kind: string }>(app.db, "select kind from runs where id=?", chain.askRunId);
  const originConversation = await conversationOfRun(app, chain.askRunId);
  const userId = await runUser(app, r.id);
  if (origin?.kind !== "ask" || !originConversation || await runUser(app, chain.askRunId) !== userId) return null;
  const conversationId = await reportConversation(app, chain, r);
  return { chain, rootId, originConversation, conversationId, userId };
}

/** Includes the original topic and the one the owner chose for later reports. */
export async function codeAssistantIn(app: App, callerId: string | null, userId: string, r: Run) {
  const target = await codeAssistantFor(app, r);
  const conversation = await conversationOfRun(app, callerId);
  if (!target || target.userId !== userId || !conversation ||
    (conversation !== target.originConversation && conversation !== target.conversationId) ||
    !await one(app.db, "select 1 from runs where id=? and kind='ask'", callerId) || await runUser(app, callerId) !== userId) return null;
  return target;
}

export type CodeSyncConflict = { space: string; label: string; conflicts: string[] };

function syncConflictText(runId: string, conflicts: CodeSyncConflict[]) {
  return ["## 有 Git 同步冲突等助手决定（没有给本人发卡片）",
    ...conflicts.map(c => `- 仓库 ${c.space}，${c.label}：${c.conflicts.join("、") || "没有列出的冲突文件"}`),
    `用 settle_code_task（run_id=${runId}）：sync_abort 放弃同步（resume=true 可接着做原任务）；sync_retry 在 note 写清怎样解决，再试一轮；确实需要本人处理，才用 sync_owner 写清原因。续轮受原交办预算限制。`,
  ].join("\n");
}

async function pendingCodeQuestions(app: App, rootId: string, onlyNew = false) {
  return (await all<{ id: string }>(app.db, `select id from asks where status='pending' and json_extract(context,'$.codeQuestionWorkId')=?
    ${onlyNew ? "and json_extract(context,'$.codeQuestionHandedOff') is null" : ""}
    and not exists (select 1 from asks owner where owner.status='pending' and json_extract(owner.context,'$.codeQuestionId')=asks.id)
    order by created_at, rowid`, rootId)).map(a => a.id);
}

async function codeQuestionsText(app: App, ids: string[]) {
  if (!ids.length) return "";
  return ["## 编码 Agent 的未答提问（没有给本人发卡片）",
    ...await seqMap(ids, async id => {
      const ask = await getAsk(app, id);
      return [`- ${id}（运行 ${ask.runId}）：${truncate(ask.question, 1500)}`,
        ask.options.length ? `  选项：${ask.options.map(o => o.label).join(" / ")}` : "",
        ask.ui?.fields?.length ? truncate(fieldsText(ask.ui.fields), 1500) : ""].filter(Boolean).join("\n");
    }),
    "能定的用 settle_code_task(action=answer_question, ask_id=提问 id, note=答案)，编码侧可以用 wait_answer 取；只有本人能定时才用 ask_owner，自己改写成一两句，不贴文件列表或工作区路径。不再需要的问题用 withdraw_ask 撤掉。",
  ].join("\n");
}

/** Queue or extend the same assistant turn while the code is in flight. A terminal round carries its own list. */
export async function wakeAssistantForCodeQuestions(app: App, rootId: string) {
  if (!moduleEnabled("coding")) return;
  return withinTx(app.db, async () => {
    const chain = (await getRun(app, rootId)).output.codeChain as CodeChain | undefined;
    if (!chain?.lastCodeRunId) return;
    const r = await getRun(app, chain.lastCodeRunId);
    if (r.status !== "queued" && r.status !== "running") return;
    const target = await codeAssistantFor(app, r);
    const ids = await pendingCodeQuestions(app, rootId, true);
    if (!target || !ids.length) return;
    const waiting = await assistantTurnFor(app, rootId);
    if (waiting?.status === "running") return;
    const { conversationId, userId } = target;
    const queued = waiting ? await getRun(app, waiting.id) : null;
    if (queued && queued.lane !== conversationId) return;
    const messageId = newId("msg");
    await run(app.db, "insert into messages(id,conversation_id,role,text,run_id,meta,created_at) values(?,?,?,?,?,?,?)",
      messageId, conversationId, "assistant", `编码交办 ${rootId} 还在推进。\n\n${await codeQuestionsText(app, ids)}`, r.id, JSON.stringify({ codeQuestionWake: rootId, record: true }), now());
    await anchorAnswer(app, messageId);
    await run(app.db, "update conversations set updated_at=? where id=?", now(), conversationId);
    if (queued) {
      await updateQueuedRun(app, queued.id, { input: { ...queued.input, messageIds: [...(queued.input.messageIds as string[]), messageId] } });
    } else {
      await createRun(app, {
        kind: "ask", spaceId: (await getThread(app, conversationId)).spaceId, title: "编码交办：编码 Agent 有提问",
        input: { conversationId, messageIds: [messageId], handoff: { kind: "code-tasks", runId: r.id, workId: rootId }, denyTools: CODE_HANDOFF_DENY },
        lane: conversationId, parentId: chain.askRunId, userId,
      });
    }
    for (const id of ids) await run(app.db, "update asks set context=json_set(context,'$.codeQuestionHandedOff',1) where id=?", id);
  });
}

/** A running handoff may have missed new questions or the terminal result. */
export async function finishCodeAssistantTurn(app: App, turn: Run) {
  const handoff = turn.input.handoff as Handoff | undefined;
  if (turn.kind !== "ask" || !handoff?.workId || !["code-tasks", "code"].includes(handoff.kind)) return;
  const chain = (await getRun(app, handoff.workId)).output.codeChain as CodeChain | undefined;
  if (!chain?.lastCodeRunId) return;
  const last = await getRun(app, chain.lastCodeRunId);
  if (!await codeAssistantFor(app, last)) return;
  if (last.status === "queued" || last.status === "running") await wakeAssistantForCodeQuestions(app, handoff.workId);
  else if (last.output.codeResultMessageId && !last.output.codeResultHandedOff)
    await withinTx(app.db, () => wakeAssistantForCodeResult(app, last.id));
}

/**
 * The owner steered the work from another conversation of theirs (a later topic of the group, a
 * private chat): from now on it reports there. Kept on the ask run that started it, apart from the
 * chain, so a round saving an older copy of the chain does not undo it. True when it moved.
 */
export async function followOwner(app: App, runId: string, conversationId: string | undefined, userId: string): Promise<boolean> {
  if (!conversationId) return false;
  const chain = await codeChainFor(app, await getRun(app, runId));
  if (!chain?.askRunId) return false;
  const owner = async (id: string) => (await one<{ user_id: string | null }>(app.db, "select user_id from conversations where id = ?", id))?.user_id ?? null;
  if (await owner(conversationId) !== userId || await owner(chain.conversationId) !== userId) return false;
  if (await reportConversation(app, chain) === conversationId) return false;
  // Where the whole work is followed moves, not only this delegation's reports: wake-ups and other
  // rounds started from the same request follow too.
  return moveHome(app, chain.askRunId, conversationId, null, { pin: true });
}

/**
 * Tasks the round cannot move (held up, failed too often, never reached, no ruling) wait on the
 * assistant that started the work. It is woken for them while the rest of the work goes on — it does
 * not wait for the work to stop — and settles each (settle_code_task); nothing reaches the owner
 * unless it passes a question on. One turn per work at a time: a later one picks up what came since.
 */
export async function wakeAssistantForTasks(app: App, rootId: string): Promise<string | null> {
  if (!moduleEnabled("coding")) return null;
  return withinTx(app.db, async () => {
    const last = await one<{ id: string }>(app.db, "select id from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) order by created_at desc limit 1", rootId, rootId);
    if (!last) return null;
    const r = await getRun(app, last.id);
    const chain = r.output.codeChain ? await codeChainFor(app, r) : null;
    if (!chain || !(await listTasks(app, rootId)).some(t => t.state === "assistant")) return null;
    // Each transition to "assistant" has already notified the supervisor, including the question id.
    if (await longTaskForRun(app, rootId) || await assistantTurnFor(app, rootId)) return null;
    const conversationId = await reportConversation(app, chain, r);
    const messageId = newId("msg");
    await run(app.db, "insert into messages(id,conversation_id,role,text,run_id,meta,created_at) values(?,?,?,?,?,?,?)",
      messageId, conversationId, "assistant", `编码交办 ${rootId} 还在推进，有修改项等你处理。\n\n${await waitingText(app, rootId)}`, r.id, JSON.stringify({ codeTasks: rootId, record: true }), now());
    await anchorAnswer(app, messageId);
    return (await createRun(app, {
      kind: "ask",
      spaceId: (await getThread(app, conversationId)).spaceId,
      title: "编码交办：修改项等助手处理",
      input: { conversationId, messageIds: [messageId], handoff: { kind: "code-tasks", runId: r.id, workId: rootId }, denyTools: CODE_HANDOFF_DENY },
      lane: conversationId,
      parentId: chain.askRunId, userId: await runUser(app, r.id),
    })).id;
  });
}

/**
 * When a delegation stops (approved, out of automatic rounds, failed, no changes), the assistant
 * that started it takes a turn in that conversation: it reads the result, tells the owner what
 * came out and what is left, and does what it can without coding tools (those would bypass the
 * automatic round limit). The progress card still shows the details. Once per final round.
 */
async function wakeAssistantForCodeResult(app: App, runId: string) {
  if (!moduleEnabled("coding")) return;
  const r = await getRun(app, runId);
  const chain = r.output.codeChain ? await codeChainFor(app, r) : null;
  if ((r.status !== "cancelled" && r.output.verdict === "awaiting-review") || await retryInProgress(app, r)) return;
  const messageId = r.output.codeResultMessageId as string | undefined;
  if (!chain && !r.output.codeResultHandedOff && ["done", "failed", "cancelled"].includes(r.status)) {
    if (await signalCodeWork(app, runId, `编码轮结束：${r.status}，${r.output.verdict ?? r.error ?? ""}`))
      await setRunOutput(app, runId, { codeResultHandedOff: true });
    return;
  }
  if (!chain || !messageId || r.output.codeResultHandedOff || chain.lastCodeRunId !== r.id || r.output.verdict === "awaiting-plan" || r.output.verdict === "awaiting-design") return;
  // Stopped on the owner's word: whoever stopped it already told them.
  if (r.output.stoppedByOwner) return;
  // An automatic next round is already queued: nothing to tell yet.
  if (r.status === "done" && r.output.verdict === "changes-requested" && chain.round < maxCodeRounds(app, chain) && !chain.awaitingUser) return;
  const supervised = await signalCodeWork(app, runId, `第 ${chain.round} 轮结束：${r.status}，${r.output.reviewStop ?? r.output.verdict ?? r.error ?? ""}`, ["not-converging", "stalemate", "polishing"].includes(String(r.output.reviewStop)));
  const rootId = await isTaskWork(app, r.id) ? await workRootOf(app, r.id) : chain.rounds[0];
  const waiting = await assistantTurnFor(app, rootId);
  const conversationId = await reportConversation(app, chain, r);
  if (!supervised && waiting && await codeAssistantFor(app, r) &&
    (waiting.status === "running" || (await getRun(app, waiting.id)).lane !== conversationId)) return;
  await setRunOutput(app, runId, { codeResultHandedOff: true });
  if (supervised) return;
  // The owner moved this work to another conversation (new Feishu topic): the handoff goes there.
  let movedMessageId = messageId;
  const written = await one<{ text: string; conversation_id: string }>(app.db, "select text, conversation_id from messages where id = ?", messageId);
  if (written && written.conversation_id !== conversationId) {
    const handoffText = written.text;
    if (handoffText) {
      movedMessageId = newId();
      await run(app.db, "insert into messages(id,conversation_id,role,text,run_id,meta,created_at) values(?,?,?,?,?,?,?)",
        movedMessageId, conversationId, "assistant", handoffText, r.id, JSON.stringify({ codeResult: r.id, record: true, movedFrom: written.conversation_id }), now());
      await anchorAnswer(app, movedMessageId);
    }
  }
  const handoff = { kind: "code", runId, workId: rootId };
  // An unstarted turn takes the result too: one turn, which now also reports.
  if (waiting?.status === "queued" && (await getRun(app, waiting.id)).lane === conversationId) {
    const q = await getRun(app, waiting.id);
    const ids = await seqFilter((q.input.messageIds as string[] | undefined) ?? [], async id =>
      !await one(app.db, "select 1 from messages where id=? and json_extract(meta,'$.codeQuestionWake') is not null", id));
    if (await updateQueuedRun(app, q.id, { input: { ...q.input, messageIds: [...ids, movedMessageId], handoff }, title: `编码交办第 ${chain.round} 轮结束：${r.status}` })) return;
  }
  await createRun(app, {
    kind: "ask",
    spaceId: (await getThread(app, conversationId)).spaceId,
    title: `编码交办第 ${chain.round} 轮结束：${r.status}${r.output.verdict ? `（${r.output.verdict}）` : ""}`,
    input: { conversationId, messageIds: [movedMessageId], handoff, denyTools: CODE_HANDOFF_DENY },
    lane: conversationId,
    parentId: chain.askRunId, userId: await runUser(app, r.id),
  });
}

type Handoff = { kind: string; runId?: string; workId?: string };

/**
 * A turn in the same conversation that was about this very work (its wake note or messages name the
 * round or the work) and ended after the round did, saying something: it has told the owner the
 * result already (a wake-up the assistant set to check on the round fired while it finished). The
 * handoff turn then has nothing to add. Returns that turn's id.
 */
export async function reportedSince(app: App, conversationId: string, handoff: Handoff, self: string): Promise<string | null> {
  if (handoff.kind !== "code" || !handoff.runId) return null;
  const r = await getRun(app, handoff.runId);
  const finished = r.finishedAt;
  if (!finished || (r.output.verdict === "sync-conflict" && r.output.syncConflict) ||
    (handoff.workId && (await pendingCodeQuestions(app, handoff.workId)).length)) return null;
  const names = [handoff.runId, handoff.workId].filter((x): x is string => !!x);
  const turns = await all<{ id: string; input: string }>(app.db,
    `select id, input from runs where kind = 'ask' and status = 'done' and id != ? and json_extract(input, '$.conversationId') = ?
       and json_extract(input, '$.handoff') is null and finished_at > ? and coalesce(json_extract(output, '$.quiet'), 0) = 0 order by finished_at desc limit 5`,
    self, conversationId, finished);
  for (const t of turns) {
    const ids = ((JSON.parse(t.input) as { messageIds?: string[] }).messageIds ?? []);
    if (!ids.length) continue;
    const said = (await all<{ text: string }>(app.db, `select text from messages where id in (${ids.map(() => "?").join(",")})`, ...ids)).map((m) => m.text).join("\n");
    if (names.some((n) => said.includes(n))) return t.id;
  }
  return null;
}

/**
 * What the host itself already put before the owner about this round: its cards (the confirm, the
 * “先推送验证” offer, questions on the work's tasks) and notifications (paused, out of rounds). The
 * handoff turn reports only what these do not say.
 */
export async function hostToldOwner(app: App, handoff: Handoff): Promise<string[]> {
  if (handoff.kind !== "code" || !handoff.runId) return [];
  const r = await getRun(app, handoff.runId);
  const target = await codeAssistantFor(app, r);
  type Card = { id: string; question: string; options: string };
  const asks = await all<Card>(app.db,
    "select id, question, options from asks where status = 'pending' and created_at >= ? and json_extract(context, '$.notificationOnly') is not 1 and json_extract(context, '$.handler') is not null and (run_id = ? or json_extract(context, '$.rootId') = ? or json_extract(context, '$.workId') = ?)",
    r.createdAt, handoff.runId, handoff.workId ?? "", handoff.workId ?? "");
  const older = target ? await all<Card>(app.db, `select id, question, options from asks where status='pending' and kind='question' and user_id=?
    and json_extract(context,'$.notificationOnly') is not 1 and coalesce(json_extract(context,'$.handler'),'') in ('','code-sync','code-question')
    and run_id in (select value from json_each(?))`, target.userId, JSON.stringify(target.chain.rounds)) : [];
  const cards = [...new Map([...asks, ...older].map(card => [card.id, card])).values()];
  const notes = await all<{ title: string; body: string }>(app.db,
    // A silent one is only a line in the web's list: the owner was not told by it.
    "select title, body from notifications where at >= ? and coalesce(json_extract(context, '$.urgency'), 'normal') != 'silent' and (link like ? or link like ? or json_extract(context, '$.runId') = ?)",
    r.createdAt, `%${handoff.runId}%`, `%${handoff.workId ?? handoff.runId}%`, handoff.runId);
  const cut = (s: string) => (s.length > 1500 ? `${s.slice(0, 1500)}…` : s);
  return [
    ...cards.map((a) => `- 卡片 ${a.id}：${cut(a.question)}${(JSON.parse(a.options) as { label: string }[]).length ? `\n  按钮：${(JSON.parse(a.options) as { label: string }[]).map((o) => o.label).join(" / ")}` : ""}`),
    ...notes.map((n) => `- 通知「${n.title}」：${cut(n.body)}`),
  ];
}
