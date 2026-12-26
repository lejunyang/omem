import { seqSome } from "../../../core/seq.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { abortBranchSync, activeBranchSync, checkSyncBranch, queueBranchSync, type BranchSync } from "../branch/code-round-sync.ts";
import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, withinTx } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { createAsk, getAsk, lapseAsk, registerAskHandler, setAskResult } from "../../../kernel/asks/asks.ts";
import { abortSync, syncInProgress, unmerged } from "../branch/code-sync.ts";
import type { CodeSyncConflict } from "../tasks/code-chain.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { getRun, runUser, setRunOutput, type Run } from "../../../kernel/agent/run/runs.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { latestRound, roundStage } from "../code-steer.ts";
import { OWNER } from "../../../core/users.ts";
import { type CodeInput, isBranchReview } from "./request.ts";
import { worktreesOf, codeRepos } from "./worktrees.ts";

/** Every round of a delegation or branch review, from its first run. */
export async function workRoundIds(app: App, rootId: string) {
  return (await all<{ id: string }>(app.db, "select id from runs where id = ? or (kind = 'code' and json_extract(input, '$.continueFrom') = ?)", rootId, rootId)).map((x) => x.id);
}

/** What the coding Agent is told when Git stops on conflicts. */
export function conflictTask(wt: WorktreeRef, files: string[], label: string, task: string, inline = false) {
  return `# 解决 Git 冲突：${label}

仓库 ${wt.space} 的工作区 ${wt.path} 里，下面这些文件有冲突：

${files.map((f) => `- ${f}`).join("\n")}

这次交办的任务（供理解改动意图）：

${truncate(task, 3000)}

要求：
1. 读两边的改动（\`git diff\`、\`git log --merge\`、\`git show :2:<文件>\` / \`:3:<文件>\`），按两边的意图合并，不要简单地选一边丢掉另一边的功能。
2. 业务上拿不准取舍的（两边都改了同一个规则、同一个接口）用 ask_user 提问，给出选项并说明各自的后果；没收到答复前不要猜。
3. 解决后删掉所有冲突标记，只跑和冲突解决相关的检查。
4. ${inline ? "按同步工具的说明完成提交或登记，留在这个会话接着做。" : "不要 commit，不要继续或中止 merge / rebase / cherry-pick / revert，宿主会接着做。"}
5. 结束时逐个文件说明怎么解决的；实在解决不了的，说明卡在哪里，宿主会转交。`;
}

const SYNC_GO = "已解决，继续";
const SYNC_STOP = "放弃这次同步";

/** Conflicts the coding Agent could not resolve: the owner resolves them in the worktree, or gives up the sync. */
export async function askSyncConflict(app: App, r: Run, conversationId: string | null, left: (CodeSyncConflict & { path?: string })[], why?: string) {
  return createAsk(app, {
    runId: r.id,
    conversationId,
    userId: await runUser(app, r.id),
    question: [
      `「${truncate(r.title, 40)}」的 Git 同步有冲突没能自动解决：`,
      ...left.map(l => why
        ? `- ${l.space}（${l.label}）：${l.conflicts.length} 个冲突文件${l.conflicts.length ? `（${l.conflicts.slice(0, 3).join("、")}${l.conflicts.length > 3 ? "等" : ""}）` : ""}`
        : `- ${l.space}（${l.label}）：${l.conflicts.join("、")}\n  工作区：${l.path}`),
      ...(why ? [`需要你处理：${why}`] : []),
      "在工作区里解决、对这些文件 git add 之后点“继续”（不用 commit）；也可以放弃这次同步，工作区回到同步前的样子。",
    ].join("\n"),
    options: [{ label: SYNC_GO }, { label: SYNC_STOP }],
    context: { handler: "code-sync", codeRunId: r.id, ...(why ? { assistantRouted: true } : {}) },
  });
}

async function stoppedSync(app: App, r: Run) {
  const rootId = String(r.input.continueFrom ?? r.id);
  const root = await getRun(app, rootId);
  const pending = root.output.syncPending as CodeSyncConflict[] | null | undefined;
  const latest = await latestRound(app, r.id);
  if (!pending?.length || latest.id !== r.id || r.output.verdict !== "sync-conflict" ||
    [root, r].some(run => run.output.appliedAt || run.output.discardedAt || run.output.supersededBy))
    throw new HttpError(409, "这次 Git 同步已经处理或交办已结束，卡片不再可用");
  return { root, pending };
}

async function closeSyncCards(app: App, rootId: string, reason: string) {
  for (const id of await workRoundIds(app, rootId)) {
    for (const ask of await all<{ id: string }>(app.db, "select id from asks where run_id=? and status='pending' and json_extract(context,'$.handler')='code-sync'", id))
      await lapseAsk(app, ask.id, reason);
  }
}

async function abortStoppedSync(app: App, r: Run, pending?: CodeSyncConflict[]) {
  const rootId = String(r.input.continueFrom ?? r.id);
  const active = await activeBranchSync(app, rootId);
  for (const wt of await worktreesOf(app, rootId)) {
    if (!existsSync(wt.path) || (pending && !pending.some(p => p.space === wt.space))) continue;
    if (active) await abortBranchSync(app, r, wt);
    else abortSync(wt.path);
    if (pending && (syncInProgress(wt.path) || unmerged(wt.path).length)) throw new HttpError(409, `${wt.space} 还有没处理完的 Git 冲突`);
  }
  await setRunOutput(app, rootId, { syncPending: null });
  await setRunOutput(app, r.id, { verdict: "sync-aborted", reviewAskId: null });
  await closeSyncCards(app, rootId, "这次 Git 同步已放弃");
}

/** Only the assistant of the exact stopped round can act, and only within the normal round budget. */
export async function settleCodeSync(app: App, args: { runId: string; callerId: string | null; userId: string; action: "sync_abort" | "sync_retry" | "sync_owner"; note: string; resume?: boolean }, checkSpace: (id: string) => unknown | Promise<unknown>) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const { codeAssistantIn, maxCodeRounds, queueNextCodeRound, saveCodeChain } = await import("../tasks/code-chain.ts");
  const { isTaskWork, workState } = await import("../tasks/code-tasks.ts");
  const outcome = await withinTx(app.db, async () => {
    const r = await getRun(app, args.runId);
    const target = await codeAssistantIn(app, args.callerId, args.userId, r);
    if (!target || !r.output.syncConflict) throw new HttpError(403, "只能处理这个会话里交给助手的 Git 同步冲突");
    const { root, pending } = await stoppedSync(app, r);
    if (r.status !== "done") throw new HttpError(409, "等这一轮结束后再处理同步冲突");
    const trees = await worktreesOf(app, root.id);
    for (const p of pending) {
      const wt = trees.find(w => w.space === p.space);
      if (!wt || !existsSync(wt.path)) throw new HttpError(409, `找不到 ${p.space} 的工作区`);
    }
    for (const wt of trees) await checkSpace(wt.space);
    if (args.action === "sync_owner") {
      const open = typeof r.output.reviewAskId === "string" ? await getAsk(app, r.output.reviewAskId) : null;
      if (open?.status === "pending") return `已在等本人处理（${open.id}）。`;
      await closeSyncCards(app, root.id, "助手重新交给本人处理");
      const ask = await askSyncConflict(app, r, target.conversationId, pending, args.note);
      await setRunOutput(app, r.id, { reviewAskId: ask.id });
      return `已交给本人（${ask.id}）。`;
    }
    if (args.action === "sync_abort") {
      await abortStoppedSync(app, r, pending);
      const ready = { ...target.chain, awaitingUser: false, waitReason: undefined };
      await saveCodeChain(app, ready, ready.askRunId, ...ready.rounds);
    }
    return { r, root, chain: target.chain };
  });
  if (typeof outcome === "string") return outcome;
  const { r, root, chain } = outcome;
  const abort = args.action === "sync_abort";
  const syncOnly = !!(root.input as CodeInput).syncOnly || !!(r.input as CodeInput).syncOnly || !!(r.input as CodeInput).moveToTarget;
  if (abort && (!args.resume || root.input.syncOnly)) return "已放弃这次同步，工作区已退出冲突状态，没有另开一轮。";
  const next = await withinTx(app.db, async () => {
    if (!abort) await stoppedSync(app, await getRun(app, r.id));
    const work = await isTaskWork(app, r.id) ? await workState(app, root.id) : null;
    if (work?.paused) return null;
    const title = abort ? "已放弃上次 Git 同步，继续原任务" : "按助手说明继续 Git 同步";
    const queued = await queueNextCodeRound(app, chain, `${title}\n\n${args.note}`, {
      afterSyncStop: { maxRounds: work?.until ?? maxCodeRounds(app, chain) },
      execution: work?.execution, reviewExecution: work?.reviewExecution,
      resumeSessionId: typeof r.output.coderSessionId === "string" ? r.output.coderSessionId : undefined,
      extraInput: { syncResumeFrom: r.id, resumeInterruptedCoding: abort || !syncOnly,
        ...(abort ? { skipImplicitSync: true } : { syncResume: true, syncAssistantNote: args.note, syncOnly }) },
    });
    if (queued) await closeSyncCards(app, root.id, "助手已接手处理这次 Git 同步");
    return queued;
  });
  if (next) return `${abort ? "已放弃同步；" : "已交代如何解决冲突；"}第 ${next.chain.round} 轮已排上（${next.run.id}）。`;
  return `${abort ? "已放弃同步；" : "同步仍停在冲突；"}交办暂停、轮数已用完或刚有变更，未另开一轮。`;
}

registerAskHandler("code-sync", async (app, ask, ctx) => {
  const r = await getRun(app, String(ctx.codeRunId));
  const rootId = String(r.input.continueFrom ?? r.id);
  const root = await getRun(app, rootId);
  if (ask.choice === 1) {
    await withinTx(app.db, async () => {
      const pending = ctx.assistantRouted ? (await stoppedSync(app, await getRun(app, r.id))).pending : undefined;
      await abortStoppedSync(app, r, pending);
    });
    // Said on the card that was clicked; the web's list keeps a line.
    await setAskResult(app, ask.id, "已放弃这次同步，工作区回到了同步前的样子。");
    await notify(app, { userId: ask.userId, runId: r.id, title: `已放弃这次同步：${root.title}`, body: "工作区回到了同步前的样子。", link: `#/runs/${r.id}`, urgency: "silent" });
    return;
  }
  const note = ask.choice === null ? ask.answer ?? "" : (ask.answer ?? "").slice(SYNC_GO.length + 1);
  try {
    if (ctx.assistantRouted) await stoppedSync(app, await getRun(app, r.id));
    const live = await activeBranchSync(app, rootId);
    await queueGitRound(app, r, `继续 Git 同步（本人已处理冲突）${note.trim() ? `：${note.trim()}` : ""}`, {
      syncResume: true, syncOnly: !!(root.input as CodeInput).syncOnly || !!(r.input as CodeInput).moveToTarget,
      ...(live ? { syncResumeFrom: r.id } : {}),
    }, ask.userId, live && typeof r.output.coderSessionId === "string" ? r.output.coderSessionId : undefined);
    await closeSyncCards(app, rootId, "本人已继续这次 Git 同步");
  } catch (e) {
    await setAskResult(app, ask.id, `失败：没能继续同步。${(e as Error).message}`);
    await notify(app, { userId: ask.userId, runId: r.id, title: `没能继续同步：${root.title}`, body: `${(e as Error).message}\n\n冲突还停在工作区里；处理后在交办页的“分支”里再点继续，或放弃这次同步。`, link: `#/runs/${r.id}`, tone: "warning" });
  }
}, async (app, ask, ctx, by) => {
  if (ctx.assistantRouted) {
    if (ask.userId !== by) throw new HttpError(403, "只有被问的人能处理同步冲突");
    await stoppedSync(app, await getRun(app, String(ctx.codeRunId)));
  }
});

/** Queue a round that moves the unapplied work onto the target branch's latest commit. */
export async function queueMoveToTarget(app: App, runId: string, userId: string, mode: "merge" | "rebase" = "merge") {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const run = await latestRound(app, runId);
  if (isBranchReview(run)) throw new HttpError(400, "分支评审没有要移动的改动");
  const tasks = await import("../tasks/code-tasks.ts");
  if (await tasks.isTaskWork(app, run.id) && (roundStage(run) !== "ended" || await seqSome(await tasks.listTasks(app, await tasks.workRootOf(app, run.id)), async task => task.state === "todo" || await tasks.stranded(app, task))))
    return requestCodeSync(app, run.id, { pull: true, mode }, userId);
  return queueGitRound(app, run, `${mode === "merge" ? "合并目标分支的最新提交，集中处理冲突" : "将改动变基到目标分支的最新提交"}（冲突交给编码 Agent，解决不了找本人）`, { moveToTarget: true, moveToTargetMode: mode }, userId);
}

/** Queue a round that merges or rebases the work branch onto another branch (conflicts to the coding Agent). */
export async function queueSyncRound(app: App, runId: string, sync: { onto: string; mode: "merge" | "rebase" }, userId: string) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  return requestCodeSync(app, runId, sync, userId);
}

export async function requestCodeSync(app: App, runId: string, sync: BranchSync, userId: string) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const run = await latestRound(app, runId);
  if (isBranchReview(run)) throw new HttpError(400, "分支评审没有工作分支");
  const root = String(run.input.continueFrom ?? run.id);
  const first = await getRun(app, root);
  if (first.output.appliedAt || first.output.discardedAt) throw new HttpError(409, "这次交办已经确认或丢弃");
  const repos = await codeRepos(app, run.spaceId!, (run.input as CodeInput).repos);
  const selected = sync.space ? repos.filter(repo => repo.id === sync.space) : repos;
  if (!selected.length) throw new HttpError(400, "space 只能指定这次交办里的仓库");
  for (const repo of selected) checkSyncBranch(repo.rootPath!, sync.onto);
  await queueBranchSync(app, run, selected.map(repo => repo.id), sync);
  const tasks = await import("../tasks/code-tasks.ts");
  const taskMode = !!first.input.taskMode;
  if (userId === OWNER && taskMode) await tasks.renewBudget(app, root, Number(run.input.round ?? 1));
  if (roundStage(run) !== "ended") return getRun(app, run.id);
  if (taskMode && await seqSome(await tasks.listTasks(app, root), async task => task.state === "todo" || await tasks.stranded(app, task))) {
    const next = await (await import("../code-loop.ts")).advanceWork(app, root, { owner: userId === OWNER });
    if (next) return next;
    throw new HttpError(409, "已登记待同步请求，但交办目前不能继续编码");
  }
  return queueGitRound(app, run, `同步工作分支${sync.onto ? `到 ${sync.onto}` : ""}（只处理冲突）`, { syncOnly: true }, userId);
}

/** A round of Git work in the same worktrees: in the delegation's conversation, or standalone (web, CLI). */
async function queueGitRound(app: App, run: Run, task: string, extraInput: Record<string, unknown>, userId: string, resumeSessionId?: string) {
  const { codeChainFor, queueNextCodeRound } = await import("../tasks/code-chain.ts");
  const chain = await codeChainFor(app, run);
  if (chain) {
    const next = await queueNextCodeRound(app, chain, task, { manual: true, extraInput, resumeSessionId });
    if (!next) throw new HttpError(409, "原交办记录不完整，无法继续");
    return next.run;
  }
  const { queueStandaloneFix, workRuns } = await import("../review/review-fix.ts");
  const rootId = String(run.input.continueFrom ?? run.id);
  return queueStandaloneFix(app, rootId, (await workRuns(app, rootId)).at(-1)!, task, userId, extraInput);
}
