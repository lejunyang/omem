import { missingReview, pendingReview, requireReviewed } from "../review/required.ts";
import { seqFilter, seqSome } from "../../../core/seq.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { checkTaskDuration } from "../../improve/drift.ts";
import { workBudgetStop, longTaskForRun, signalCodeWork } from "../../supervise/supervisor-code.ts";
import type { App } from "../../../core/app.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { aiLine } from "../../../kernel/agent/ai/model-names.ts";
import { all, one, run, dbBegun, dbTurn, oneAtATime, dbAfter } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { OWNER } from "../../../core/users.ts";
import { cancelAsk, createAsk, registerAskHandler, releaseAsk, setAskResult, type Ask } from "../../../kernel/asks/asks.ts";
import { codeAssistantFor, codeChainFor, queueNextCodeRound, reportConversation, saveCodeChain, wakeAssistantForTasks, type CodeChain } from "../tasks/code-chain.ts";
import { addCodeNote, endQuotaWait, latestRound, pendingNotes, roundStage } from "../code-steer.ts";
import { requireLessonReason } from "../code-lessons.ts";
import { assertStageCoverage, checkEvidenceText, runStageChecks } from "../checks/code-check-plan.ts";
import { hasBranchSyncRequests } from "../branch/code-round-sync.ts";
import { ownGit, pushHint, requirePushLogins } from "../branch/delegation-remote.ts";
import { othersReviewOf, worktreesOf } from "../code.ts";
import {
  addTask, getTask, listCheckpoints, listTasks, renewBudget, setWorkState, deferTask, POLISH_STAGES, ownerQuestionText, stranded, taskLabel, toAssistant, hasAssistant,
  retriesBy, ASSISTANT_RETRIES, updateTask, workOwner, workRootOf, workState, workTitle, lastRound, TASK_STATE_LABEL, type CodeTask, type WorkState,
} from "../tasks/code-tasks.ts";
import { askConfirm, type RoundContext } from "../review/review-chain.ts";
import { reviewCardLinks } from "../review/review-card.ts";
import { requireCodeUser, reviewAddress } from "../review-decisions.ts";
import { confirmHold, releaseHeldConfirms } from "../code-confirm-hold.ts";
import { autoConfirms } from "../checks/code-ci.ts";
import { queueStandaloneFix } from "../review/review-fix.ts";
import { independenceWarnings } from "../review/review.ts";
import { addRunEvent, getRun, runUser, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import { codeDesigns } from "../extension-points.ts";
import { roundOf, hostFindings } from "./checks.ts";

// ---- what next ------------------------------------------------------------------------------------

/** The rounds of auto tasks the last stage reviews asked for did not go down: stop and say so. */
function notConverging(stages: number[]) {
  const last = stages.slice(-3);
  return last.length === 3 && last[0] > 0 && last[1] >= last[0] && last[2] >= last[1];
}

export async function nextStep(app: App, run: Run, rc: RoundContext): Promise<{ verdict: string; continuedRunId?: string }> {
  const rootId = await workRootOf(app, run.id);
  await hostFindings(app, rootId, run);
  const tasks = await listTasks(app, rootId);
  const w = await workState(app, rootId);
  const todo = tasks.filter((t) => t.state === "todo");
  const owner = tasks.filter((t) => t.state === "owner");
  const mine = tasks.filter((t) => t.state === "assistant");
  await ensureOwnerAsks(app, rootId);
  const finish = async (verdict: string, extra: Record<string, unknown> = {}) => {
    await setRunOutput(app, run.id, { verdict, reviewStage: "done", ...extra });
    return { verdict };
  };
  if (todo.length || (w.reverts ?? []).length || (await pendingNotes(app, run.id)).length || await hasBranchSyncRequests(app, rootId)) {
    if (w.paused) return finish("paused", { reviewStop: "paused" });
    // Only review fixes left, POLISH_STAGES stage reviews after the requirement was done (and as many
    // after each such stop): stop, and let the assistant judge what is still worth doing.
    const stage = (w.stages ?? []).length - 1;
    // From the later of the last such stop and when the requirement, as it stands, was done.
    const polished = w.deliverableAt != null ? stage - Math.max(w.deliverableAt, w.polishAt ?? -1) : 0;
    if (polished >= POLISH_STAGES && todo.every((t) => t.kind === "fix") && !(w.reverts ?? []).length) {
      await setWorkState(app, rootId, { paused: "polishing", polishAt: stage });
      await notifyOwner(app, rootId, run, "交办暂停", `需求本身的修改项早就做完了，之后 ${polished} 次阶段评审一直在提新问题，先停下。${leftText(todo, owner)}看一下剩下的值不值得改：还要改就回“继续”；不改了，在交办页把它们放下，就可以确认推送。`, { assistantReports: true });
      return finish("paused", { reviewStop: "polishing" });
    }
    if (notConverging(w.stages ?? [])) {
      await setWorkState(app, rootId, { paused: "not-converging" });
      await notifyOwner(app, rootId, run, "交办暂停", `越改问题越多：最近三次阶段评审要改的问题数是 ${(w.stages ?? []).slice(-3).join(" → ")}，没有减少，先停下。${leftText(todo, owner)}看一下修改项：照现在的做法接着改就回“继续”，要换做法就说怎么改，不做了就丢弃。`);
      return finish("paused", { reviewStop: "not-converging" });
    }
    const supervisor = await longTaskForRun(app, rootId);
    const stop = supervisor && await workBudgetStop(app, supervisor, rootId);
    if (stop) {
      await setWorkState(app, rootId, { paused: "budget" });
      await signalCodeWork(app, rootId, stop);
      return finish("paused", { reviewStop: "budget" });
    }
    if (roundOf(run) >= w.until) {
      const more = await extendBudget(app, rootId, w, run);
      if (!more.go) {
        await setWorkState(app, rootId, { paused: "budget", stopWhy: more.why });
        await notifyOwner(app, rootId, run, "交办暂停", `${more.why}，先停下来问你。${leftText(todo, owner)}回“继续”就接着做（再推进 ${w.budget} 轮）；要换做法或者不做了，直接说。`);
        return finish("paused", { reviewStop: "budget" });
      }
      rc.event("status", { text: `原先估的 ${w.until} 轮用完了；这一轮有进展，接着做` });
    }
    const next = await queueRound(app, rootId, run);
    if (next) {
      rc.event("status", { text: `排上第 ${roundOf(next)} 轮：${todo.map((t) => taskLabel(t.seq)).join("、")}` });
      // What the next round cannot move goes to the assistant now, not when the work stops.
      if (mine.length) await wakeAssistantForTasks(app, rootId);
      return { ...await finish("continuing"), continuedRunId: next.id };
    }
    return finish("paused", { reviewStop: "paused" });
  }
  // The assistant is woken for its tasks when this round's run ends (code-chain.ts): the work waits on it, not on the owner.
  if (mine.length) return finish("awaiting-assistant", { reviewStop: "assistant" });
  if (owner.length) return finish("awaiting-owner", { reviewStop: "owner" });
  if (!await canConfirmWork(app, rootId, run)) return finish("paused", { reviewStop: "check" });
  const result = await finish("approved", { reviewStop: null });
  await completed(app, rootId, await getRun(app, run.id));
  return result;
}

async function canConfirmWork(app: App, rootId: string, run: Run) {
  try {
    requireReviewed(await getRun(app, rootId));
    await assertStageCoverage(app, run);
    return true;
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (run.output.reviewStop !== "check") await notifyOwner(app, rootId, run, "交办还不能确认推送", error.message);
    return false;
  }
}

/**
 * The work is done: what was done and what the owner decided not to, and the confirm card. `asked`:
 * the owner is waiting for this very card (they confirmed, and a sync had to come first).
 */
async function completed(app: App, rootId: string, run: Run, opts: { asked?: boolean } = {}) {
  const tasks = await listTasks(app, rootId);
  const count = (s: CodeTask["state"]) => tasks.filter((t) => t.state === s).length;
  const fixes = tasks.filter((t) => t.kind === "fix" && t.state === "done").length;
  // With a design (designs/work.ts) the owner reads the work by its decisions; the tasks follow.
  const design = await codeDesigns().designDigest(app, rootId);
  const digest = [
    design,
    await checkEvidenceText(app, run),
    missingReview(run)?.message,
    await independenceWarnings(app, run.id, roundOf(run)),
    `**修改项**：完成 ${count("done")} 项${fixes ? `（其中评审问题 ${fixes} 个）` : ""}${count("wontdo") ? `，不做 ${count("wontdo")} 项` : ""}${count("reverted") ? `，回退 ${count("reverted")} 项` : ""}`,
    tasks.filter((t) => t.state === "done").slice(0, 8).map((t) => `- ${taskLabel(t.seq)} ${t.title}`).join("\n"),
  ].filter(Boolean).join("\n");
  const chain = (run.output as { codeChain?: CodeChain }).codeChain ?? null;
  // The confirm card pushes too: the earlier “先推送验证 / 以后再做” card has nothing left to offer.
  const offered = (await workState(app, rootId)).deliverAsk;
  if (offered) await cancelAsk(app, offered);
  // Named after the delegation, not its last round (“交办第 4 轮：修改项 T2”).
  // A card sent only to be withdrawn a minute later is noise: while the CI's own push or the
  // assistant that started the work may still settle it, the card waits (code-confirm-hold.ts).
  const ci = await autoConfirms(app, rootId);
  const held = opts.asked ? null : await confirmHold(app, rootId, run, ci);
  const ask = await askConfirm(app, run, chain, `交办完成：${(await getRun(app, rootId)).title}`, digest, held);
  await setRunOutput(app, run.id, { reviewAskId: ask.id });
  const release = () => void dbTurn(() => releaseHeldConfirms(app)).catch((e) => console.warn("[omem] 确认卡没能发出：", (e as Error).message));
  // A fix of the CI may go out again by itself (agents.codeCi.redeliver); otherwise the card waits for the owner.
  void import("../checks/code-ci.ts").then((m) => dbAfter(() => m.afterWorkCompleted(app, rootId))).catch((e) => console.warn("[omem] CI 修复后自动推送失败：", (e as Error).message))
    .then(() => dbAfter(() => (held === "ci" ? releaseAsk(app, ask.id) : false))).catch(() => {});
  if (held === "assistant") release();
}

/**
 * A round that only brought the target branch's new commits onto the work branch (sync / move to
 * target, no coding) after every task was settled. Queuing it took the confirm card back; without
 * conflicts the change is the one reviewed, so the merged commit gets the full repository check and
 * the card comes again. Conflicts resolved on the way were not reviewed: no card, the owner is told
 * how to go on. Null when the work was not done (it goes on as before).
 */
export async function confirmAfterSync(app: App, codeRunId: string, conflicts: number, rc: RoundContext): Promise<{ verdict: string; title: string; text: string } | null> {
  const run = await getRun(app, codeRunId);
  const rootId = await workRootOf(app, run.id);
  const tasks = await listTasks(app, rootId);
  const w = await workState(app, rootId);
  if (pendingReview(await getRun(app, rootId))) return { verdict: "awaiting-review", title: "点名的评审项还没完成", text: "请先补审，再确认交付。" };
  const settled = tasks.some((t) => t.state === "done") && tasks.every((t) => ["done", "wontdo", "reverted"].includes(t.state));
  if (!settled || w.paused || (w.reverts ?? []).length || (await pendingNotes(app, run.id)).length || await hasBranchSyncRequests(app, rootId)) return null;
  const finish = async (verdict: string, title: string, text: string, extra: Record<string, unknown> = {}) => {
    await setRunOutput(app, run.id, { verdict, reviewStage: "done", ...extra });
    return { verdict, title, text };
  };
  if (conflicts) return finish("synced", "同步时解决了冲突，还不能确认", `合并时解决了 ${conflicts} 处冲突，这些解决没有评审过。在网页上给这次交办加一项“复核同步时解决的冲突”，或直接说要改什么，评审过后会再出确认卡。`);
  rc.event("status", { text: "只合入了目标分支的新提交、没有冲突：对合并后的提交跑全量检查，通过就沿用上一轮的评审" });
  let passed = false;
  try {
    passed = await runStageChecks(app, run, [], rc.signal, rc.event, { pause: "sync" });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return finish("synced", "同步完成，检查没能跑", error.message);
  }
  if (!passed) return finish("synced", "同步后检查没通过", `${await checkEvidenceText(app, run)}\n\n在网页上看检查输出；要改就给这次交办加修改项或直接说。`.trim());
  if (!await canConfirmWork(app, rootId, run)) return finish("paused", "同步完成，还不能确认", "仓库检查的依据不全，见交办页面。", { reviewStop: "check" });
  await setRunOutput(app, run.id, { verdict: "approved", reviewStage: "done", reviewStop: null, reviewSkipped: "只合入了目标分支的新提交，没有冲突，沿用上一轮的评审" });
  await completed(app, rootId, await getRun(app, run.id), { asked: true });
  return { verdict: "approved", title: "同步完成，检查通过，可以确认", text: "已重新发出确认卡。" };
}

const DELIVER = ["先推送验证", "剩下的以后再做"] as const;

/**
 * The requirement is done and only review fixes are left: the owner may push what was reviewed and
 * try it while the fixes go on, or set the rest aside for a later delegation on the branch, instead of
 * waiting for reviews to run dry. It does not hold the work up; unanswered, the fixes go on.
 */
export async function askDeliver(app: App, rootId: string, run: Run, todo: CodeTask[]) {
  const tasks = await listTasks(app, rootId);
  const own = tasks.filter((t) => t.kind !== "fix" && t.state === "done");
  const chain = (run.output as { codeChain?: CodeChain }).codeChain ?? null;
  const address = await reviewAddress(app, run);
  if (await workRootOf(app, run.id) !== rootId) throw new HttpError(403, "交付卡与原交办不符");
  if (rootId !== run.id) await requireCodeUser(app, await getRun(app, rootId), address.decision.ownerId);
  const branch = !address.decision.limited && (await worktreesOf(app, rootId)).some((w) => w.commits);
  return createAsk(app, {
    ...address,
    ...(chain ? { conversationId: await reportConversation(app, chain) } : {}),
    question: [
      `**需求做完了：${(await getRun(app, rootId)).title}**`,
      await reviewCardLinks(app, run),
      `需求拆出的 ${own.length} 项都已完成并通过检查：\n${own.slice(0, 8).map((t) => `- ${t.title}`).join("\n")}`,
      `评审还提了 ${todo.length} 个问题待改：\n${todo.slice(0, 5).map((t) => `- ${t.title}`).join("\n")}${todo.length > 5 ? `\n- ……共 ${todo.length} 个` : ""}`,
      `这些问题照常在改，不用回复。${branch ? "想先实际试一下，可以把评审过的版本推上去（之后的修改接着提交在同一分支）；" : ""}觉得剩下的不值得这次改，可以记成以后再做，同一分支下次交办会接上。${branch ? await pushHint(app, rootId) : ""}`,
    ].join("\n\n"),
    options: (branch ? DELIVER : DELIVER.slice(1)).map((label) => ({ label })),
    context: { handler: "work-deliver", rootId },
  });
}

/**
 * Push the work branches and keep the work open (deliverBranchWork), noted on the work. While a round
 * codes, what goes out is the checkpoint the last stage review saw, not the round's half-done commits.
 */
export async function deliverWork(app: App, rootId: string, opts: { force?: boolean; checkpoint?: number } = {}) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const { deliverBranchWork } = await import("../branch/code-branch.ts");
  const { offeredHeads } = await import("../code-delivery.ts");
  const w = await workState(app, rootId);
  const last = await lastRound(app, rootId);
  const reviewed = (await listCheckpoints(app, rootId)).find((checkpoint) => checkpoint.seq === w.stageAt);
  const coding = ["queued", "running"].includes(last.status);
  const seq = opts.checkpoint;
  if (seq !== undefined && opts.force) throw new HttpError(400, "中途交付不能强制覆盖远端历史");
  if (seq === undefined && !coding) await assertStageCoverage(app, last);
  const res = await deliverBranchWork(app, last.id, { force: opts.force, ...(seq !== undefined ? { exact: true, ...await offeredHeads(app, rootId, seq) } : coding && reviewed ? { heads: reviewed.heads } : {}) });
  if (res.pushed.length) {
    await setWorkState(app, rootId, { delivered: [...(w.delivered ?? []), { at: new Date().toISOString(), branches: res.pushed.map((p) => ({ space: p.space, branch: p.branch, head: p.head })) }] });
    await (await import("../../flows/delivery.ts")).recordFlowPush(app, last.id, "owner");
    (await import("../checks/code-ci.ts")).watchPushLater(app, { userId: await workOwner(app, rootId), runId: last.id, pushed: res.pushed });
    await (await import("../../flows/signals.ts")).checkGitSignalsAfterPush(app).catch(err => console.warn("推送后核对流程信号失败", err));
  }
  return res;
}

// Delivery operates on the latest round, which can change between posting the card and executing it.
async function deliveryChoice(app: App, ask: Ask, rootId: string, by: string, checkpoint?: number) {
  if (!ask.runId || await workRootOf(app, ask.runId) !== rootId || by !== ask.userId)
    throw new HttpError(403, "交付卡与原交办或发起人不符");
  const run = await lastRound(app, rootId);
  for (const id of new Set([rootId, ask.runId, run.id])) await requireCodeUser(app, id === run.id ? run : await getRun(app, id), by);
  const picked = ask.choice !== null ? ask.options[ask.choice]?.label : DELIVER.find((l) => (ask.answer ?? "").trim().startsWith(l));
  if (checkpoint !== undefined) {
    if (by !== OWNER) throw new HttpError(403, "只有本人能确认推送检查点");
    if (ask.choice === null) throw new HttpError(400, "请选择确认并推送或暂不推送");
  } else if (picked === DELIVER[0] && (!ask.options.some(o => o.label === picked) || (await reviewAddress(app, run)).decision.limited)) {
    throw new HttpError(403, "这次交办没有授权提前推送");
  }
  return { picked, run };
}

registerAskHandler("work-deliver", async (app: App, ask: Ask, ctx) => {
  const { rootId, checkpoint } = ctx as { rootId: string; checkpoint?: number };
  const { picked, run } = await deliveryChoice(app, ask, rootId, ask.answeredBy ?? "", checkpoint);
  try {
    if (checkpoint !== undefined ? ask.answeredBy === OWNER && ask.choice === 0 : picked === DELIVER[0]) {
      const res = await deliverWork(app, rootId, { checkpoint });
      // What came of the click is said on the card that was clicked; the web's list keeps a line.
      const went = [res.pushed.length ? `已${await ownGit(app, rootId)}推送到 ${res.pushed.map((p) => `${p.branch}（${p.head.slice(0, 8)}）`).join("、")}，剩下的修改项接着做。` : "没有要推送的分支。", ...res.notes].join("\n");
      await setAskResult(app, ask.id, went);
      await notify(app, { userId: ask.userId, runId: run.id, title: `已推送：${(await getRun(app, rootId)).title}`, body: went, link: `#/runs/${run.id}`, urgency: "silent" });
    } else if (checkpoint === undefined && picked === DELIVER[1]) {
      for (const t of (await listTasks(app, rootId)).filter((x) => x.kind === "fix" && x.state === "todo")) await deferTask(app, rootId, t.seq, "本人：先交付，以后再改", { by: ask.userId, kind: "owner", text: "本人选了先交付，这一项以后再做" });
      // Nothing left to code once the round in progress ends: the work comes to its usual confirm.
      await advanceWork(app, rootId, { owner: true });
      await setAskResult(app, ask.id, "剩下的评审问题记成以后再做了。");
    }
  } catch (e) {
    await setAskResult(app, ask.id, `失败：没能${picked ?? "处理"}。${(e as Error).message}`);
    await notify(app, { userId: ask.userId, runId: run.id, title: `没能${picked ?? "处理"}：${(await getRun(app, rootId)).title}`, body: `${(e as Error).message}\n\n改动还在工作分支上；处理后在交办页上再推送。`, link: `#/runs/${run.id}`, tone: "warning" });
  }
}, async (app, _ask, ctx, by, answer) => {
  const { picked } = await deliveryChoice(app, answer, ctx.rootId as string, by, ctx.checkpoint as number | undefined);
  // Not logged in to Git yet: refused with what to do, the card stays to be clicked again.
  if (picked === DELIVER[0]) await requirePushLogins(app, ctx.rootId as string);
});

/** `what` (“交办暂停”) with the work's own name is the title: the owner has to tell which of several delegations it is. */
/**
 * `assistantReports`: the assistant that started the work looks at what is left first and comes back
 * with a suggestion (code-chain.ts stopText) — until then there is nothing for the owner to do, so
 * with such an assistant this only goes into the web's list.
 */
async function notifyOwner(app: App, rootId: string, run: Run, what: string, body: string, opts: { assistantReports?: boolean } = {}) {
  if (await signalCodeWork(app, rootId, what + "：" + body, ["polishing", "not-converging"].includes(String((await workState(app, rootId)).paused)))) return;
  const quiet = !!opts.assistantReports && !!await codeAssistantFor(app, await getRun(app, run.id));
  await notify(app, { userId: await workOwner(app, rootId), runId: run.id, title: `${what}：${await workTitle(app, rootId)}`, body: `${roundOf(run) > 1 ? `第 ${roundOf(run)} 轮后：` : ""}${body}`, link: `#/runs/${run.id}`, ...(quiet ? { urgency: "silent" as const } : {}) });
}

/** What is left, by name: “还有 3 项待做：T2「…」、T5「…」等；另有 1 项等你决定。” */
function leftText(todo: CodeTask[], owner: CodeTask[]): string {
  const names = todo.slice(0, 3).map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 30)}」`).join("、");
  return `${todo.length ? `还有 ${todo.length} 项待做：${names}${todo.length > 3 ? " 等" : ""}` : "没有待做的修改项"}${owner.length ? `；另有 ${owner.length} 项等你决定` : ""}。`;
}

/**
 * The rounds given without the owner (`until`) are used up: whether the loop goes one more by itself.
 * The number is mostly the coder's guess when it split the work, not a limit anyone set — stopping at
 * it to ask “go on?” while the work is moving only makes the owner say “继续”. So while the round just
 * done finished a task that still stands, it goes on, a round at a time; the review's own stops (not
 * converging, only polishing) are checked before this and still hold. It stops to ask once when the
 * owner named the number of rounds, when the round finished nothing, or after `codeRoundsMax` rounds
 * since the owner last had a say.
 */
async function extendBudget(app: App, rootId: string, w: WorkState, last: Run): Promise<{ go: true } | { go: false; why: string }> {
  const round = roundOf(last);
  if (w.budgetBy === "owner") return { go: false, why: `你定的 ${w.budget} 轮用完了` };
  const ran = round - (w.since ?? 0);
  if (ran >= app.config.agents.autoAdvance.codeRoundsMax) return { go: false, why: `已经连着自动做了 ${ran} 轮还没做完` };
  const finished = (await listCheckpoints(app, rootId)).filter((c) => c.by === last.id).flatMap((c) => c.tasks);
  if (!await seqSome(finished, async (seq) => ["done", "verify"].includes((await getTask(app, rootId, seq)).state))) return { go: false, why: `第 ${round} 轮没有做完任何一项` };
  await setWorkState(app, rootId, { until: round + 1 });
  return { go: true };
}

/**
 * The next round, coding the tasks still to do: in the same chain (the conversation that asked, its
 * progress card) or, for work started on the web, after the last round. The budget was checked by
 * the caller; null when the work cannot go on (applied, discarded, its workspace gone).
 */
async function queueRound(app: App, rootId: string, last: Run, label?: string): Promise<Run | null> {
  const todo = await seqFilter(await listTasks(app, rootId), async (t) => t.state === "todo" || await stranded(app, t));
  const title = `修改项 ${todo.map((t) => taskLabel(t.seq)).join("、") || label || "回退与重做"}`;
  const w = await workState(app, rootId);
  const running = ["queued", "running"].includes(last.status);
  const sessionId = last.output.coderSessionId as string | undefined;
  try {
    const chain = await codeChainFor(app, last);
    if (chain) {
      const fresh = ((await getRun(app, rootId)).output.codeChain as CodeChain | undefined) ?? chain;
      const ready = { ...fresh, maxRounds: w.until, awaitingUser: false, waitReason: undefined };
      await saveCodeChain(app, ready, ready.askRunId, ...ready.rounds);
      return (await queueNextCodeRound(app, ready, title, { manual: !running, resumeSessionId: sessionId, execution: w.execution, reviewExecution: w.reviewExecution }))?.run ?? null;
    }
    // Coded and reviewed here, also after rounds an outside Agent did (a delegation turned task-driven).
    return await queueStandaloneFix(app, rootId, last.id, title, await runUser(app, last.id), { peerCoder: undefined, peerReviewer: undefined, ...(w.execution ? { execution: w.execution } : {}), ...(w.reviewExecution ? { reviewExecution: w.reviewExecution } : {}) }, { allowRunning: last.id });
  } catch (e) {
    if (e instanceof HttpError) return null;
    throw e;
  }
}

/**
 * The owner did something (answered, added a task, said go on, reverted): a new budget, and when no
 * round is running, the next one starts now. Returns the round that started, if any.
 */
export async function advanceWork(app: App, rootId: string, opts: { owner?: boolean } = {}): Promise<Run | null> {
  if (!moduleEnabled("coding")) return null;
  const last = await lastRound(app, rootId);
  const rounds = await all(app.db, "select output from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)", rootId, rootId) as { output: string }[];
  if (rounds.some((r) => { const o = JSON.parse(r.output); return o.appliedAt || o.discardedAt; })) throw new HttpError(409, "这次交办已经确认或丢弃了，新的要求请重新交办");
  if (last.output.verdict === "sync-conflict" && last.output.syncConflict) return null;
  if (opts.owner) await renewBudget(app, rootId, roundOf(last));
  const busy = ["queued", "running"].includes(last.status) || !!await one(app.db, "select 1 from runs where kind = 'review' and status in ('queued', 'running') and json_extract(input, '$.codeRunId') = ?", last.id);
  // Its round waits for a spent quota: the owner's word ends the wait, the round itself is the one to go on.
  if (busy && opts.owner) await endQuotaWait(app, last.id);
  if (busy) return null;
  const w = await workState(app, rootId);
  const tasks = await listTasks(app, rootId);
  if (await seqSome(tasks, async (t) => t.state === "todo" || await stranded(app, t)) || (w.reverts ?? []).length) {
    if (w.paused) return null;
    // Past the rounds given, what the assistant settles goes on only while the work is moving (extendBudget); else it waits for the owner.
    if (!opts.owner && roundOf(last) >= w.until && !(await extendBudget(app, rootId, w, last)).go) return null;
    const next = await queueRound(app, rootId, last);
    if (next) await setRunOutput(app, last.id, { verdict: "continuing", reviewStop: null });
    return next;
  }
  // Nothing to code: what was left were questions now settled, or set aside while it was paused (by
  // the assistant too: a pause holds back rounds, not the confirm of work with nothing left to do).
  if (!tasks.some((t) => ["assistant", "owner", "verify", "coding"].includes(t.state)) && ["awaiting-owner", "awaiting-assistant", "paused"].includes(String(last.output.verdict))) {
    if (w.paused) await setWorkState(app, rootId, { paused: null });
    if (!await canConfirmWork(app, rootId, last)) {
      await setRunOutput(app, last.id, { verdict: "paused", reviewStop: "check" });
      return null;
    }
    await setRunOutput(app, last.id, { verdict: "approved", reviewStop: null });
    await completed(app, rootId, await getRun(app, last.id));
  }
  return null;
}

// ---- owner questions --------------------------------------------------------------------------------
const SKIP = "不做这一项";

/**
 * One card per task waiting for the owner, in the conversation the work reports to (or the home page).
 * Tasks waiting on the assistant never get one: it is woken for them (wakeAssistantForTasks) and
 * passes on to the owner only what it cannot settle, as a question with options (settleTask).
 */
async function ensureOwnerAsks(app: App, rootId: string) {
  const w = await workState(app, rootId);
  const asks = { ...(w.asks ?? {}) };
  const last = await lastRound(app, rootId);
  const chain = (last.output as { codeChain?: CodeChain }).codeChain;
  let changed = false;
  for (const t of (await listTasks(app, rootId)).filter((x) => x.state === "owner")) {
    const id = asks[String(t.seq)];
    if (id && await one(app.db, "select 1 from asks where id = ? and status = 'pending'", id)) continue;
    const ask = await createAsk(app, {
      runId: last.id,
      conversationId: chain ? await reportConversation(app, chain) : null,
      userId: await workOwner(app, rootId),
      question: `「${truncate((await getRun(app, rootId)).title, 40)}」的 ${taskLabel(t.seq)}「${t.title}」需要你决定：\n\n${await ownerQuestionText(app, t)}\n\n其他修改项照常推进；可以在输入框里写你的做法。`,
      options: [...t.options, SKIP].map((label) => ({ label })),
      allowText: true,
      context: { handler: "code-task", workId: rootId, seq: t.seq },
    });
    asks[String(t.seq)] = ask.id;
    changed = true;
  }
  if (changed) await setWorkState(app, rootId, { asks });
}

/**
 * The assistant settles a task waiting on it — done again (with what to do differently), not done,
 * or passed on to the owner as a question with options — or relays the owner's answer to one waiting
 * on the owner. What it may do is decided here, not by its instructions:
 * - a task waiting on the owner moves only on the owner's words this turn: once the card is out the
 *   work waits for them (the assistant decided before asking, `toDecide`), it is not answered for them
 *   in a background turn;
 * - one task goes back to be done at most ASSISTANT_RETRIES times by the assistant alone;
 * - a retry starts the next round only within the budget (advanceWork).
 * A card already sent closes, saying who answered it.
 */
export async function settleTask(app: App, rootId: string, seq: number, a: { action: "retry" | "skip" | "owner" | "later"; text: string; ownerWords: boolean; question?: string; options?: string[] }, by: string) {
  const t = await getTask(app, rootId, seq);
  if ((a.action === "later" || a.action === "skip") && !a.ownerWords) await requireLessonReason(app, `${taskLabel(seq)} `, t.origin.findings ?? [], a.text);
  // A review fix still to do may be set aside or turned down too: the assistant judges it against what the work is for.
  if ((a.action === "later" || a.action === "skip") && t.state === "todo") {
    if (t.kind !== "fix" && !a.ownerWords) throw new HttpError(409, `${taskLabel(seq)} 是需求本身的一项，只有本人能说不做或以后再做`);
    if (a.action === "later") await deferTask(app, rootId, seq, a.text, { by, kind: "assistant", text: `以后再做：${a.text}` });
    else {
      await updateTask(app, rootId, seq, { state: "wontdo" }, { by, kind: "assistant", text: `不做：${a.text}` });
      await rejectFindings(app, t, a.text);
    }
    return advanceWork(app, rootId, { owner: a.ownerWords });
  }
  if (t.state !== "assistant" && t.state !== "owner") throw new HttpError(409, `${taskLabel(seq)} 现在是「${TASK_STATE_LABEL[t.state]}」，不在等处理`);
  if (t.state === "owner") {
    if (a.action === "owner") throw new HttpError(409, `${taskLabel(seq)} 已经在等本人`);
    if (!a.ownerWords) throw new HttpError(403, `${taskLabel(seq)} 在等本人决定（卡片已经发给本人）：本人在这一轮回答了才转达，不替本人作决定，也不替本人说不做；在本人回答之前这一项不动，别的项照常推进`);
  }
  if (a.action === "retry" && t.state === "assistant" && !a.ownerWords && retriesBy(t) >= ASSISTANT_RETRIES)
    throw new HttpError(409, `${taskLabel(seq)} 你已经让它重做过 ${retriesBy(t)} 次还没好：换一种做法要本人定，用 owner 写清问题和两三个选项；做不了的用 skip 写理由`);
  if (a.action === "owner") {
    const options = (a.options ?? []).map((o) => o.trim()).filter(Boolean);
    if (!a.question?.trim() || options.length < 2) throw new HttpError(400, "交给本人要写 question（本人要定什么、为什么只有本人能定）和两三个 options（各自的做法）；没有可选的做法、只是要人去做事的（补字段、等别的团队），用 skip 写明在等什么");
    await updateTask(app, rootId, seq, { state: "owner", question: a.question.trim(), options }, { by, kind: "assistant", text: `交给本人：${a.text}` });
    await ensureOwnerAsks(app, rootId);
    return null;
  }
  const verb = { skip: "不做", later: "以后再做", retry: "重做" }[a.action];
  const note = { by, kind: "assistant" as const, text: `${verb}：${a.text}` };
  // The owner's words are their decision (taskText shows it); the assistant's stay a note on the task.
  const answer = a.ownerWords ? { answer: a.text } : {};
  if (a.action === "later") await deferTask(app, rootId, seq, a.text, note);
  else if (a.action === "skip") {
    await updateTask(app, rootId, seq, { state: "wontdo", ...answer }, note);
    if (!a.ownerWords) await rejectFindings(app, t, a.text);
  } else await updateTask(app, rootId, seq, { state: "todo", attempts: 0, ...answer }, note);
  await closeTaskAsk(app, rootId, seq, `已由助手转达你在对话里的回答（${verb}）：${truncate(a.text, 300)}`);
  return advanceWork(app, rootId, { owner: a.ownerWords });
}

/** The findings behind a review fix the assistant turned down: rejected, with its reason, as review-lead's would be. */
async function rejectFindings(app: App, t: CodeTask, why: string) {
  for (const id of t.origin.findings ?? []) await run(app.db, "update review_findings set state = 'rejected', triage_note = ? where id = ?", `助手驳回：${truncate(why, 900)}`, id);
}

/** Tasks the assistant may add on its own to one delegation (what the requirement asked and nobody did). */
export const ASSISTANT_ADDS = 5;

/**
 * The assistant adds a task the work is missing: something the requirement asked for that no task
 * covers, or a fix the reviews missed. Coded in the next round, within the budget like any retry.
 */
export async function addAssistantTask(app: App, rootId: string, a: { title: string; doneWhen: string; ownerWords: boolean }, by: string) {
  const added = (await listTasks(app, rootId)).filter((t) => t.notes[0]?.kind === "assistant" && t.notes[0].text.startsWith("助手新增")).length;
  if (!a.ownerWords && added >= ASSISTANT_ADDS) throw new HttpError(409, `这次交办你已经自己加了 ${added} 项；再加要本人同意（本人说了再在那一轮加），或者用 continue_code_run（when=now）交代给编码 Agent`);
  const task = await addTask(app, rootId, { title: a.title.trim(), doneWhen: a.doneWhen.trim(), kind: "build", origin: { note: a.doneWhen.trim() } }, by);
  await updateTask(app, rootId, task.seq, {}, { by, kind: "assistant", text: `助手新增：${truncate(a.doneWhen.trim(), 1500)}` });
  return { task: await getTask(app, rootId, task.seq), next: await advanceWork(app, rootId, { owner: a.ownerWords }) };
}

/** The owner's answer to a task's question: done their way, or not at all. Then the work goes on. */
export async function answerTask(app: App, rootId: string, seq: number, a: { choice?: string | null; text?: string | null; skip?: boolean }, by: string) {
  const t = await getTask(app, rootId, seq);
  // The owner may also settle a task the assistant holds: their word comes first.
  if (t.state !== "owner" && t.state !== "assistant") throw new HttpError(409, `${taskLabel(seq)} 现在是「${TASK_STATE_LABEL[t.state]}」，不在等你决定`);
  const text = [a.choice && a.choice !== SKIP ? a.choice : "", a.text?.trim() ?? ""].filter(Boolean).join("：");
  if (a.skip || a.choice === SKIP) await updateTask(app, rootId, seq, { state: "wontdo", answer: text || "不做" }, { by, kind: "owner", text: `本人决定不做${a.text?.trim() ? `：${a.text.trim()}` : ""}` });
  else {
    if (!text) throw new HttpError(400, "选一个做法，或者写下你要怎么做");
    await updateTask(app, rootId, seq, { state: "todo", answer: text, attempts: 0 }, { by, kind: "owner", text: `本人决定：${text}` });
  }
  await closeTaskAsk(app, rootId, seq);
  return advanceWork(app, rootId, { owner: true });
}

/**
 * At start: a card left for a task that no longer waits on the owner (it moved on, or now waits on the
 * assistant) closes, and the assistant is woken for tasks waiting on it that no turn is taking.
 */
const durationChecks = new WeakSet<App>();

function watchTaskDurations(app: App) {
  if (durationChecks.has(app)) return;
  durationChecks.add(app);
  const check = async () => {
    const coding = await all<{ work_id: string; seq: number }>(app.db, `select t.work_id,t.seq from runs r join code_tasks t
      on t.work_id=coalesce(json_extract(r.input,'$.continueFrom'),r.id)
      where r.kind='code' and r.status='running' and (json_extract(r.input,'$.longTaskId') is not null
        or exists (select 1 from long_tasks lt where lt.source_kind='code' and lt.source_id=t.work_id and lt.status='active'))
      and t.state='coding' and json_extract(t.origin,'$.slow') is null`);
    for (const row of coding) {
      const t = await getTask(app, row.work_id, row.seq);
      const note = await checkTaskDuration(app, t);
      if (!note) continue;
      await signalCodeWork(app, t.workId, note, true);
      await updateTask(app, t.workId, t.seq, { origin: { ...t.origin, slow: true } });
    }
  };
  const timer = setInterval(oneAtATime(check), 60_000);
  timer.unref();
  app.events.once("close", () => clearInterval(timer));
}

export async function reconcileWaiting(app: App) {
  if (!moduleEnabled("coding")) return { closed: 0, woken: 0, moved: 0 };
  watchTaskDurations(app);
  // Confirm cards held back when the process stopped go out, or wait out what is left of their hold.
  void dbTurn(() => releaseHeldConfirms(app)).catch((e) => console.warn("[omem] 确认卡没能发出：", (e as Error).message)); await dbBegun();
  let closed = 0;
  // “按评审修改？” cards still open on reviews of someone else's branch (sent before such reviews
  // stopped asking): the code is the author's, there is nothing to decide here.
  for (const a of await all<{ id: string; run_id: string }>(app.db, "select a.id, a.run_id from asks a join runs r on r.id = a.run_id where a.status = 'pending' and json_extract(a.context, '$.handler') = 'review-done' and json_extract(r.input, '$.branches') is not null")) {
    try {
      if (!await othersReviewOf(app, await getRun(app, a.run_id))) continue;
      await cancelAsk(app, a.id, "这是别人的分支，评审只出结论，问题交给作者改，不用在这里决定。");
      closed++;
    } catch (e) { console.warn(`[omem] 评审 ${a.run_id} 的卡片没能收起：${(e as Error).message}`); }
  }
  let woken = 0;
  let moved = 0;
  const ended = async (rootId: string) => (await all<{ output: string }>(app.db, "select output from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)", rootId, rootId))
    .some((r) => { const o = JSON.parse(r.output ?? "{}"); return o.appliedAt || o.discardedAt; });
  for (const a of await all<{ id: string; w: string; s: number }>(app.db, "select id, json_extract(context, '$.workId') w, json_extract(context, '$.seq') s from asks where status = 'pending' and json_extract(context, '$.handler') = 'code-task'")) {
    const t = await one<{ state: string }>(app.db, "select state from code_tasks where work_id = ? and seq = ?", a.w, a.s);
    // Confirmed (pushed) or discarded since: nothing of it waits on anyone any more.
    const over = !!t && await ended(a.w);
    // Never decided: set aside, so the next delegation on the branch asks again.
    if (over) await deferTask(app, a.w, a.s, "交办确认时还没定", { by: "host", kind: "host", text: "交办已经确认或丢弃，这一项不再等处理，记成以后再做" });
    if (t?.state === "owner" && !over) continue;
    if (t) await closeTaskAsk(app, a.w, a.s);
    await cancelAsk(app, a.id);
    closed++;
  }
  for (const { work_id } of await all<{ work_id: string }>(app.db, "select distinct work_id from code_tasks where state = 'assistant'")) {
    const rounds = await all<{ output: string }>(app.db, "select output from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)", work_id, work_id);
    if (rounds.some((r) => { const o = JSON.parse(r.output ?? "{}"); return o.appliedAt || o.discardedAt; })) continue;
    if (await hasAssistant(app, work_id)) {
      if (await wakeAssistantForTasks(app, work_id)) woken++;
      continue;
    }
    // Started without a conversation (the web, another device): nobody but the owner settles them.
    for (const t of (await listTasks(app, work_id)).filter((x) => x.state === "assistant")) await toAssistant(app, work_id, t.seq, t.question ?? "");
    await ensureOwnerAsks(app, work_id);
    const last = await lastRound(app, work_id);
    if (last.output.verdict === "awaiting-assistant") await setRunOutput(app, last.id, { verdict: "awaiting-owner", reviewStop: "owner" });
    moved++;
  }
  return { closed, woken, moved };
}

/**
 * The owner asks for another stage review (one was cut off, or they want a second look): the review
 * marker goes back to checkpoint `from` (default: the one before the latest) and a round with nothing
 * to code runs it on what changed since. Its findings become tasks as usual.
 */
export async function reviewAgain(app: App, rootId: string, opts: { from?: number } = {}): Promise<Run> {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  await (await import("../checks/recheck-guard.ts")).requireRecheckIdle(app, rootId);
  const latest = (await listCheckpoints(app, rootId)).at(-1)?.seq ?? 0;
  if (!latest) throw new HttpError(409, "还没有可以评审的改动");
  const last = await lastRound(app, rootId);
  if (["queued", "running"].includes(last.status)) throw new HttpError(409, `第 ${roundOf(last)} 轮还在进行，结束后会照常评审`);
  const from = Math.max(0, Math.min(opts.from ?? latest - 1, latest - 1));
  await setWorkState(app, rootId, { stageAt: from, paused: null });
  await renewBudget(app, rootId, roundOf(last));
  // A round that only asks for review: no task to code, no revert, so it is not a revert-only round.
  const next = await advanceWork(app, rootId, { owner: true }) ?? await queueRound(app, rootId, last, `重新评审（检查点 ${from} → ${latest}）`);
  if (!next) throw new HttpError(409, "这次交办现在不能再开一轮（已确认、丢弃，或工作区已经不在）");
  await setRunOutput(app, last.id, { verdict: "continuing", reviewStop: null });
  return next;
}

/** The task's card closes; `how` (who settled it, how) shows on the card instead of a bare “expired”. */
export async function closeTaskAsk(app: App, rootId: string, seq: number, how?: string) {
  const w = await workState(app, rootId);
  const id = w.asks?.[String(seq)];
  if (!id) return;
  await cancelAsk(app, id, how);
  const asks = { ...(w.asks ?? {}) };
  delete asks[String(seq)];
  await setWorkState(app, rootId, { asks });
}

registerAskHandler("code-task", async (app: App, ask: Ask, ctx) => {
  const { workId, seq } = ctx as { workId: string; seq: number };
  const t = await getTask(app, workId, seq);
  if (t.state !== "owner" && t.state !== "assistant") return;
  const choice = ask.choice !== null ? ask.options[ask.choice]?.label ?? null : null;
  const text = choice && ask.answer?.startsWith(choice) ? ask.answer.slice(choice.length).replace(/^[：:]\s*/, "") : ask.choice === null ? ask.answer : "";
  const w = await workState(app, workId);
  const asks = { ...(w.asks ?? {}) };
  delete asks[String(seq)];
  await setWorkState(app, workId, { asks });
  await answerTask(app, workId, seq, { choice, text, skip: choice === SKIP }, ask.answeredBy ?? ask.userId);
});

/**
 * The owner's words for a task-driven delegation (continue_code_run, the run
 * page): while the coder is coding they reach it at once (code-steer.ts) and null is returned;
 * otherwise, or when `asTask`, they become a task for the current round if it can take the task,
 * or for the next round, which starts now when nothing is running.
 */
export async function ownerNote(app: App, runId: string, text: string, by: string, opts: { asTask?: boolean; item?: string } = {}): Promise<{ task: CodeTask; next: Run | null; handedTo?: Run; current?: boolean } | null> {
  const rootId = await workRootOf(app, runId);
  const last = await latestRound(app, rootId);
  const stage = roundStage(last);
  const coding = stage === "queued" || stage === "coding";
  if (coding && !opts.asTask) return null;
  if (by === OWNER) await renewBudget(app, rootId, roundOf(last));
  const current = coding && !last.input.peerCoder && !last.input.syncOnly && !last.input.moveToTarget;
  const first = text.trim().split("\n")[0];
  let task = await addTask(app, rootId, { title: truncate(first, 120), doneWhen: text.trim(), kind: by === "supervisor" ? "build" : "owner", origin: { note: text.trim(), ...(opts.item ? { item: opts.item } : {}) } }, by);
  if (current) {
    task = await updateTask(app, rootId, task.seq, { state: "coding", coderRun: last.id });
    await addCodeNote(app, last.id, `${by === "supervisor" ? "助手" : "本人"}补充修改项 ${taskLabel(task.seq)}：${text}`, by);
    return { task, next: null, current, handedTo: last };
  }
  await addRunEvent(app, last.id, "status", { text: `${by === "supervisor" ? "助手" : "本人"}补充记为待做项 ${taskLabel(task.seq)}：${truncate(first, 120)}` });
  if (stage !== "ended") return { task, next: null };
  return { task, next: await advanceWork(app, rootId, { owner: true }) };
}

/**
 * The owner switched the AI of a task-driven delegation (continue_code_run's execution or
 * review_execution): the rounds from the next one use it. A round still queued on its start keeps
 * the AI it was given; the reply says so.
 */
export async function setWorkAI(app: App, runId: string, ai: { execution?: Execution; reviewExecution?: Execution }): Promise<string> {
  if (!ai.execution && !ai.reviewExecution) return "";
  const rootId = await workRootOf(app, runId);
  await setWorkState(app, rootId, { ...(ai.execution ? { execution: ai.execution } : {}), ...(ai.reviewExecution ? { reviewExecution: ai.reviewExecution } : {}) });
  const name = (e: Execution) => aiLine(e);
  const last = await lastRound(app, rootId);
  // A round waiting for a spent quota has not got anywhere on the old AI: it takes the new one and goes on now.
  if (ai.execution && await endQuotaWait(app, last.id, ai.execution))
    return `编码改用 ${await name(ai.execution)}：${last.id} 这一轮原来在等额度恢复，现在就用它接着做。${ai.reviewExecution ? `评审改用 ${await name(ai.reviewExecution)}，从下一轮起。` : ""}`;
  const busy = last.status === "queued" || last.status === "running";
  return `${ai.execution ? `编码改用 ${await name(ai.execution)}` : ""}${ai.execution && ai.reviewExecution ? "，" : ""}${ai.reviewExecution ? `评审改用 ${await name(ai.reviewExecution)}` : ""}，从${busy ? `下一轮起（${last.id} 正在进行，要现在换就先 stop_code_run 再继续）` : "这一轮起"}。`;
}

/**
 * Words about how a task-driven delegation goes on rather than a change of their own (go on, mind
 * this, the environment works now): they reach the coder as the round's instructions — at once while
 * it codes, else with the next round, which starts now when there are tasks to do. Made a task, such
 * words could never be finished by a commit and would only come back as tries that failed.
 */
export async function workNote(app: App, runId: string, text: string, by: string): Promise<string> {
  const rootId = await workRootOf(app, runId);
  const { stage, runId: at } = await addCodeNote(app, runId, text, by);
  if (stage === "coding" || stage === "queued") return `已交给第 ${roundOf(await getRun(app, at))} 轮 ${at}，跟着它；不用再起一轮，不是卡住。`;
  const next = await advanceWork(app, rootId, { owner: true });
  if (next) return `第 ${next.input.round ?? "?"} 轮 ${next.id} 开始做，这段话作为这一轮的交代交给编码 Agent。`;
  const tasks = await listTasks(app, rootId);
  const waiting = tasks.filter((t) => t.state === "owner" || t.state === "assistant");
  const w = await workState(app, rootId);
  // There is work to do but no round started: a long task's budget refuses it inside queueRound; say so.
  const task = tasks.some((t) => t.state === "todo") ? await longTaskForRun(app, rootId) : null;
  const stop = task && await workBudgetStop(app, task, rootId);
  return [
    `记下了，下一轮开始时交给编码 Agent。${w.paused ? `交办暂停着（${w.paused}），` : stop ? `${stop}，` : roundOf(await lastRound(app, rootId)) >= w.until ? `自动推进的 ${w.until} 轮用完了，` : "现在没有待做的修改项，"}所以没有开新的一轮。`,
    waiting.length ? `在等处理的：${waiting.map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 40)}」${t.state === "assistant" ? "（等你处理）" : "（等本人决定）"}`).join("、")}。等你处理的用 settle_code_task 处理；等本人决定的，本人在这一轮回答了才用 settle_code_task（action=retry）转达。` : "",
    "要加一项新的修改，再调用一次并传 new_item=true。",
  ].filter(Boolean).join("\n");
}
