import { requireCodeUser } from "./review-decisions.ts";
import { receiveMemberGit } from "../../kernel/agent/git/member-git.ts";
import { activeBranchSync, hasBranchSyncRequests, openBranchSyncRound, queueBranchSync, roundSyncReport, runQueuedBranchSync, takeBranchSyncSteering, type BranchSync } from "./branch/code-round-sync.ts";
import { checkLessons, lessonsText } from "./code-lessons.ts";
import { executionArgs } from "../../kernel/agent/execution.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { toolAllowed } from "../../kernel/identity/tools.ts";
import { one } from "../../core/db.ts";
import { git } from "../../core/git.ts";
import { notify } from "../../kernel/asks/notify.ts";
import type { CodeSyncConflict } from "./tasks/code-chain.ts";
import { codeQuestionAnswers } from "./code-questions.ts";
import { findSpace, type Space } from "../../core/spaces.ts";
import { localStamp, truncate } from "../../core/util.ts";
import { resolveRunProfile, runRole } from "../../kernel/agent/run/runner.ts";
import type { ReviewEstimate, ReviewPlan } from "./review/review.ts";
import { getRun, ResumeRunAt, setRunOutput, type Run, type RunContext } from "../../kernel/agent/run/runs.ts";
import { indexWorktree, type WorktreeRef } from "./branch/worktree-index.ts";
import { setupCommandFor, setupDone, setupKey, workDirOf } from "./branch/workspaces.ts";
import { branchWorktree, changeBase, planBranch, settleRound, temporaryWorkBranch, siblingsText } from "./branch/code-branch.ts";
import { replyOf } from "../../kernel/agent/types.ts";
import { markNotesDelivered, notesText, pendingNotes, type RoundReview } from "./code-steer.ts";
import { codingAttemptOf, priorCodingRun, recoveryBrief, type CodingAI } from "./code-recovery.ts";
import { OWNER } from "../../core/users.ts";
import { retireRecordedSession } from "../../kernel/agent/session/session-cleanup.ts";
import { materialSpaces, materialsBrief } from "../../context/items/work/materials.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import { shell, type Check, recordHostCommand, repositoryCommand } from "./run/checks.ts";
import { type CodeInput, authoredByOthers } from "./run/request.ts";
import { type RepoResult, worktreesOf, codeRepos, patchFile, checkoutBranch, branchSummary, changeRange, ignoredAdded, reviewMetrics } from "./run/worktrees.ts";
import { conflictTask, askSyncConflict } from "./run/sync.ts";

export { shell, type Check, recordHostCommand, repositoryCommand, latestCheck } from "./run/checks.ts";
export { type CodeInput, type PeerReviewer, isBranchReview, isOthersReview, othersReviewOf, authoredByOthers, type BranchReviewRequest, createBranchReview } from "./run/request.ts";
export { type IgnoredFiles, worktreesOf, homeSpace, codeRepos, addWorktree, ignoredAdded, ignoredText, reviewMetrics, codePatches, codeDiffView } from "./run/worktrees.ts";
export { type AppliedTarget, codeFolders, codeRunsAt, codeApplyTargets, applyCodeRun, discardCodeRun, discardCodeRunAsync } from "./run/apply.ts";
export { conflictTask, settleCodeSync, queueMoveToTarget, queueSyncRound, requestCodeSync } from "./run/sync.ts";

/** The check command a round of a delegation runs in a repository: named for it, for all, or the repository's own. */
export { checkCommandOf } from "./checks/code-check-state.ts";

/** Turns a task-driven round's coder may get after its own, for what its checks sent back and what it has not got to (code-overlap.ts). */
const FOLLOW_UPS = 8;
const fence = (lang: string, body: string) => "```" + lang + "\n" + body + "\n```";

/**
 * Delegated coding: isolated worktrees (one per repository) → coding agent → project checks →
 * independent reviewer. Nothing touches the user's checkouts until they apply. While the
 * worktrees exist, the files they changed are indexed in temporary spaces (worktree-index.ts).
 */
export async function runCodeTask(ctx: RunContext) {
  const { app, run } = ctx;
  const input = run.input as CodeInput;
  const owner = requireCodeUser(app, run);
  // A later round continues the first run: same worktrees and its coding Agent session.
  const { codeChainFor, codeAssistantFor, reportConversation } = await import("./tasks/code-chain.ts");
  const chain = codeChainFor(app, run);
  const continueFrom = (input as { continueFrom?: string }).continueFrom;
  const rootRunId = continueFrom ?? run.id;
  const repos = codeRepos(app, run.spaceId!, input.repos);
  const multi = repos.length > 1;
  const dir = join(app.runsDir, rootRunId);
  const workDir = join(dir, "work");
  // The notification title names the delegation. Its body identifies the round.
  const workName = one<{ title: string }>(app.db, "select title from runs where id = ?", rootRunId)?.title ?? run.title;
  const roundNo = Number((input as { round?: number }).round ?? 1);
  const inRound = roundNo > 1 ? `第 ${roundNo} 轮：` : "";
  const canNameBranch = toolAllowed(app, owner, "name_work_branch");
  const explicitNames = (continueFrom ? getRun(app, rootRunId).input : input).branchNames as Record<string, string> | undefined;
  const nameable = new Set<string>();
  mkdirSync(join(dir, "patches"), { recursive: true });
  const known = worktreesOf(app, rootRunId);
  const worktrees: WorktreeRef[] = [];
  const branchNotes: Record<string, string> = {};
  for (const repo of repos) {
    const path = join(workDir, repo.id);
    const log = (text: string) => ctx.event("status", { text });
    const was = known.find((w) => w.space === repo.id);
    // A work branch: every round places a workspace (kept, or lent again) on the branch's latest commit.
    if (was?.commits || (!was && !input.branches)) {
      const plan = was ?? await planBranch(repo, rootRunId, { from: input.fromBranches?.[repo.id], name: input.branchNames?.[repo.id], base: input.startCommits?.[repo.id] });
      const temporary = temporaryWorkBranch(plan, rootRunId, explicitNames?.[repo.id]);
      if (temporary && canNameBranch) nameable.add(repo.id);
      const naming = temporary && input.peerCoder ? "git" : nameable.has(repo.id) ? "tool" : undefined;
      const { wt, note } = branchWorktree(app, repo, rootRunId, path, plan, log, naming);
      worktrees.push(wt);
      if (was && (was.slot !== wt.slot || was.path !== wt.path)) {
        // A retry or review reads the root's checkout even if this round stops during setup.
        known[known.indexOf(was)] = wt;
        setRunOutput(app, rootRunId, { worktrees: known });
      }
      branchNotes[repo.id] = note;
      if (!was) log(`${repo.id} 的工作分支 ${wt.branch}（${wt.newBranch ? `从${wt.cutFrom ? ` ${wt.cutFrom} 的` : ""} ${wt.base.slice(0, 8)} 切出` : `已有分支，从 ${wt.base.slice(0, 8)} 接着做`}），工作区 ${workDirOf(wt)}`);
      continue;
    }
    if (was && existsSync(was.path)) {
      worktrees.push(was);
      continue;
    }
    if (input.branches) {
      const wt = await checkoutBranch(app, repo, rootRunId, input.branches[repo.id], path, input.fetch !== false, log);
      worktrees.push(wt);
      log(`已在 ${wt.slot ? `复用工作区 ${wt.slot}` : path} 检出 ${repo.id} 的分支 ${wt.ref}（${wt.tip!.slice(0, 8)}），评审它相对 ${wt.baseRef} 的改动（分叉点 ${wt.base.slice(0, 8)}）`);
      continue;
    }
    // An older delegation whose worktree is gone: a plain worktree at the commit it began from.
    const wt = was!;
    const made = git(repo.rootPath!, ["worktree", "add", "-q", "--detach", path, wt.start ?? wt.base]);
    if (!made.ok) throw new Error(`在 ${repo.id} 创建工作区失败：${made.stderr}`);
    worktrees.push({ ...wt, path, slot: undefined, inPlace: undefined });
  }
  if (chain) {
    const { saveCodeChain } = await import("./tasks/code-chain.ts");
    if (rootRunId !== run.id) saveCodeChain(app, chain, run.id);
    (await import("../../adapters/channels/lark/cards/lark-code-progress.ts")).startCodeProgress(app, chain);
  }
  ctx.output({ worktrees });

  const askForReview = async (prompt: string, timeoutMs: number) => {
    const { askModel } = await import("../../kernel/agent/backends/oneshot.ts");
    return askModel(app, prompt, { userId: owner, signal: ctx.signal, timeoutMs, codeReview: true });
  };

  // Triage before coding: review-lead guesses the tier from the task (shown with the progress, and
  // a heavier option the post-coding triage weighs). Only when a tier has a lead to do it.
  if (!continueFrom && !input.taskMode && !input.reviewTier && !input.peerReviewer && !input.peerCoder && app.config.review.tiers.some((t) => t.lead)) {
    const { estimateReview } = await import("./review/review.ts");
    const estimate = await estimateReview(app, input.task, (p) => askForReview(p, 60_000));
    if (estimate) {
      ctx.output({ reviewEstimate: estimate });
      ctx.event("status", { text: `评审负责人预估需要「${estimate.tierName}」档：${estimate.reason}` });
    }
  }
  const commandFor = (repo: Space) => input.checks?.[repo.id] ?? input.checkCommand ?? (repo.settings.checkCommand as string | undefined);
  const branchText = (i: number) => {
    const wt = worktrees[i];
    if (!wt.commits) return "这次交办的改动由宿主生成 diff，不要提交。";
    return [branchNotes[wt.space], "按功能分几次提交（遵守仓库的提交信息规范），不要 push；这一轮结束时没提交的改动由宿主提交。", siblingsText(app, wt.space, rootRunId)].filter(Boolean).join("\n");
  };
  const where = multi
    ? `\n\n（这次要一起改 ${repos.length} 个仓库。工作目录 ${workDir} 下每个子目录是一个仓库的独立 worktree：\n${repos
        .map((r, i) => `- ${r.id}（${r.name}）：${workDirOf(worktrees[i])}${commandFor(r) ? `；检查命令：${commandFor(r)}` : ""}\n  ${branchText(i).replace(/\n/g, "\n  ")}`)
        .join("\n")}\n用 omem 工具查这几个仓库时传 space: "*"。）`
    : `${commandFor(repos[0]) ? `\n\n检查命令：${commandFor(repos[0])}` : ""}\n\n（工作目录是独立 worktree：${workDirOf(worktrees[0])}）\n\n## 分支\n\n${branchText(0)}`;
  const cwd = multi ? workDir : workDirOf(worktrees[0]);
  // The run's space may be a project; the agents read it and every repository (and their related spaces).
  const spaces = [...new Set([run.spaceId!, ...repos.map((r) => r.id), ...(input.readSpaces ?? []), ...(input.itemId ?? input.contextItemId ? await materialSpaces(app, (input.itemId ?? input.contextItemId)!, owner) : [])])];
  // Later rounds also see the business changes to the requirement points since the delegation began.
  const began = continueFrom ? getRun(app, continueFrom).createdAt : undefined;
  const itemBrief = input.itemId ? `\n\n${await materialsBrief(app, input.itemId, owner, { since: began })}`
    : input.contextItemId ? `\n\n${await materialsBrief(app, input.contextItemId, owner, { background: true })}` : "";
  // Retried after a failure: the worktree keeps what the failed attempt changed.
  const retryOf = (input as { retryOf?: string }).retryOf;
  const retried = retryOf ? getRun(app, retryOf) : null;
  // Started again after a restart, its coder having finished before it (the summary and the AI are kept).
  const ranBefore = !retried && typeof run.output.coderSummary === "string" && !!run.output.coderAI && !run.output.gitOnly;
  let coderTask = retried
    ? `${(await import("../../kernel/agent/run/retry.ts")).attemptNote(app, retried.id)}\n\n工作区里保留了它已经做的改动（git status / git diff 查看）。\n\n# 任务\n\n${input.task}${itemBrief}${where}`
    : continueFrom
    ? `# 上一轮评审要求修改

${input.task}

继续在原来的工作区里改，不要重做已经通过的部分；改完重新运行检查命令。${where}`
    : `${input.task}${itemBrief}${where}`;
  // ---- Git work first: a sync the owner asked for, finishing one stopped on conflicts, or moving the
  // work onto the target branch's latest commit. Conflicts go to the coding Agent (code-sync.ts).
  const conflictContext = () => [
    input.syncAssistantNote ? `## 助手对这次冲突的说明\n\n${input.syncAssistantNote}` : "",
    codeQuestionAnswers(app, rootRunId, run.id),
  ];
  const branchSyncRound = {
    app, run, trees: worktrees, roots: new Map(repos.map(repo => [repo.id, repo.rootPath!])), event: ctx.event,
    conflictText: (wt: WorktreeRef, stopped: import("./branch/code-sync.ts").SyncState) =>
      [conflictTask(wt, stopped.conflicts, stopped.label, input.task, true), ...conflictContext()].filter(Boolean).join("\n\n"),
  };
  const taskWork = !!getRun(app, rootRunId).input.taskMode && !input.branches && !input.peerCoder;
  // A module's kind of delegation, marked in the root run's input (a style-only one holds each turn to fixPaths).
  const rootInput = getRun(app, rootRunId).input, guards = extensions("codeTurnGuards").filter((g) => rootInput[g.inputKey]);
  const hasWork = taskWork && (await import("./tasks/code-tasks.ts")).listTasks(app, rootRunId).some(task => task.state === "todo" || task.state === "coding");
  const skipCoder = !!(input.moveToTarget || (input.syncOnly && !hasWork));
  const inlineSync = taskWork && !skipCoder && !input.syncResume ? input.sync : undefined;
  if (inlineSync && !run.output.explicitSyncQueued) {
    queueBranchSync(app, run, worktrees.filter(tree => !inlineSync.space || tree.space === inlineSync.space).map(tree => tree.space), inlineSync);
    ctx.output({ explicitSyncQueued: true });
  }
  const recoveringBranchSync = activeBranchSync(app, rootRunId);
  const synced = recoveringBranchSync ? null : await syncPhase();
  if (synced === "stopped") return { verdict: "sync-conflict" };
  if (!input.branches && !input.peerFinished && !input.moveToTarget && (skipCoder || input.syncResume || input.peerCoder)) {
    try {
      if (await runQueuedBranchSync(branchSyncRound, resolverFor)) return pauseBranchSync();
    } catch (error) {
      if (!activeBranchSync(app, rootRunId)?.stopped) throw error;
      ctx.event("status", { text: `未能完成 Git 冲突处理：${(error as Error).message}` });
      return pauseBranchSync();
    }
    if (recoveringBranchSync) setRunOutput(app, rootRunId, { syncPending: null });
  }
  const priorSyncRuns = new Map<string, Run>();
  for (let from = input.syncResume || input.resumeInterruptedCoding ? input.syncResumeFrom : undefined; from && !priorSyncRuns.has(from);) {
    const paused = getRun(app, from);
    priorSyncRuns.set(from, paused);
    from = (paused.input as CodeInput).syncResumeFrom;
  }
  // Finishing a stopped sync: continue the interrupted coding, or start the first task if it had never started.
  if ((input.syncResume && !input.syncOnly) || input.resumeInterruptedCoding) {
    const paused = [...priorSyncRuns.values()].at(-1);
    coderTask = `${String((paused ?? getRun(app, rootRunId)).input.task ?? "")}${itemBrief}${where}${paused ? `\n\n${input.task}` : ""}`;
  }
  // Keep this round's origin across restarts, failed attempts and an outside coder handing it back.
  const savedLessonBases = (retried?.output.lessonBases ?? run.output.lessonBases ?? (input.peerFinished ? run.input.lessonBases : undefined)) as Record<string, string> | undefined;
  const lessonBases = savedLessonBases ?? Object.fromEntries(worktrees.map(w => [w.space, git(workDirOf(w), ["rev-parse", "HEAD"]).stdout.trim()]));
  ctx.output({ lessonBases });
  // Dependencies: a new worktree has none, a reused one only when its lockfiles changed (workspaces.ts).
  for (const [i, repo] of repos.entries()) {
    const dir = workDirOf(worktrees[i]);
    const command = setupCommandFor(repo, dir);
    const key = command ? setupKey(dir, command) : null;
    if (!command || !key) continue;
    ctx.event("status", { text: `准备依赖${multi ? `（${repo.id}）` : ""}：${command}` });
    recordHostCommand(app, run, repo.id, "setup");
    const r = await shell(command, dir, ctx.signal);
    if (ctx.signal.aborted) throw new Error("已取消");
    if (r.code === 0) {
      setupDone(dir, key);
      ctx.event("status", { text: `依赖已准备${multi ? `（${repo.id}）` : ""}，用时 ${Math.round(r.ms / 1000)} 秒` });
    } else {
      const tail = r.output.slice(-1500);
      ctx.event("status", { text: `准备命令失败${multi ? `（${repo.id}）` : ""}，退出码 ${r.code}：\n${tail}` });
      coderTask = `${coderTask}\n\n（宿主在 ${repo.id} 运行准备命令 \`${command}\` 失败，退出码 ${r.code}，依赖可能不全；需要时自己修好再继续。输出末尾：\n${fence("", tail)}）`;
    }
  }
  // A task-driven delegation: what to revert first, then the tasks this round codes (code-tasks.ts).
  const taskMode = !!getRun(app, rootRunId).input.taskMode && !input.branches && !skipCoder && !input.peerCoder;
  // A round that only takes things back (the owner reverted, nothing to code): no coding Agent.
  let gitOnly: string | null = null;
  // Helpers the coder handed groups of tasks to (code-helpers.ts); their tasks settle with the round's.
  let helperRuns: string[] = [];
  if (taskMode) {
    const tasks = await import("./tasks/code-tasks.ts");
    const { identity } = await import("./branch/code-branch.ts");
    // What the owner (or anyone) changed on the branch since the last round: a checkpoint of its own, kept by the coder.
    const before = one<{ status: string }>(app.db, "select status from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) and id != ? order by created_at desc limit 1", rootRunId, rootRunId, run.id);
    const outside = continueFrom ? tasks.recordOutsideChanges(app, rootRunId, run.id, worktrees, identity, {
      captureOwnerEdits: before?.status === "done" && !run.output.coderStartedAt && !ranBefore,
      round: Number((input as { round?: number }).round ?? 1),
    }) : null;
    if (outside) ctx.event("status", { text: `检查点 ${outside.checkpoint.seq}：${outside.checkpoint.label}，${outside.files.length} 个文件` });
    if (!savedLessonBases) {
      for (const wt of worktrees) lessonBases[wt.space] = git(workDirOf(wt), ["rev-parse", "HEAD"]).stdout.trim();
      ctx.output({ lessonBases });
    }
    const reverted = tasks.applyReverts(app, rootRunId, worktrees, (text) => ctx.event("status", { text }), identity);
    if (!run.output.deliveryBases) ctx.output({ deliveryBases: Object.fromEntries(worktrees.map(wt => [wt.space, git(workDirOf(wt), ["rev-parse", "HEAD"]).stdout.trim()])) });
    const taken = tasks.takeTasks(app, rootRunId, run.id);
    // This run coded before a restart stopped it (its tasks are done or being verified): it goes on
    // to verification and review with what it wrote, not as a round with nothing to code.
    const planning = (!continueFrom || (input.resumeInterruptedCoding && !getRun(app, rootRunId).output.coderStartedAt)) &&
      !tasks.listTasks(app, rootRunId).some(t => t.coderRun !== run.id);
    if (continueFrom && !planning && !taken.length && !ranBefore && !input.roundNotes && !pendingNotes(app, run.id).length && !hasBranchSyncRequests(app, rootRunId)) {
      gitOnly = reverted.length ? `这一轮只做了回退：${reverted.join("；")}` : "这一轮没有要编码的修改项";
      // Only a round that reverted skips the stage review (what it took back had been reviewed).
      ctx.output({ gitOnly: reverted.length > 0 });
    }
    const w = tasks.workState(app, rootRunId);
    const list = taken.map((t) => tasks.taskText(app, t)).join("\n\n");
    const original = continueFrom && planning ? getRun(app, rootRunId).input.task : input.task;
    const head = continueFrom && !planning ? "# 这一轮要做的修改项" : `${original}${itemBrief}`;
    coderTask = [
      head,
      continueFrom && !planning ? list : taken.length && taken.every((t) => t.origin.carried) ? `## 修改项\n\n这次交办按修改项推进（做法见角色说明里的“修改项”）。先用 \`plan_tasks\` 拆分上面的任务${w.budgetBy === "owner" ? `（本人给的预算：最多自动推进 ${w.budget} 轮）` : "，并估计要几轮"}，再逐项做；同一分支上之前的交办留下的这几项也在这一轮做（任务里已经要求的不要再拆一遍）：\n\n${list}` : taken.length ? `## 修改项\n\n这次交办按修改项推进（做法见角色说明里的“修改项”），这些已经列好，逐项做：\n\n${list}` : `## 修改项\n\n这次交办按修改项推进（做法见角色说明里的“修改项”）。先用 \`plan_tasks\` 拆分${w.budgetBy === "owner" ? `（本人给的预算：最多自动推进 ${w.budget} 轮）` : "，并估计要几轮"}，再逐项做。`,
      continueFrom && !planning ? "继续在原工作区做待做项，已完成和不做的项不要重做。每项单独提交并用 finish_task 说明；可先交已验证的一批。" : "",
      (await import("./code-helpers.ts")).parallelTaskHint(app, run.id, taken, repos),
      continueFrom && typeof input.roundNotes === "string" ? input.roundNotes : "",
      outside ? `## ${outside.owner ? "本人在这一轮之前改过代码" : "分支上有别人的新提交"}\n\n${outside.owner ? "本人" : "分支上"}改过这些文件（检查点 ${outside.checkpoint.seq}）：${outside.files.slice(0, 30).join("、")}${outside.files.length > 30 ? ` 等 ${outside.files.length} 个` : ""}。这些改动保留，不要覆盖或回退；和你要做的冲突时先用 report_task 交给本人。` : "",
      where.trim(),
    ].filter(Boolean).join("\n\n");
    if (planning || taken.length) ctx.event("status", { text: taken.length ? `这一轮做 ${taken.map((t) => tasks.taskLabel(t.seq)).join("、")}` : "编码 Agent 先拆分修改项" });
  }
  // The check before coding (pre-check.ts): once, before a new delegation's first round codes; a
  // retry of that round keeps the brief it had.
  const pc = await import("./checks/pre-check.ts");
  let pre = pc.preCheckOf(app, rootRunId) ?? (retried ? pc.preCheckOf(app, retried.id) : null);
  if (pre && retried && !continueFrom) setRunOutput(app, rootRunId, { preCheck: pre });
  if (!pre && !continueFrom && !retried && !ranBefore && !skipCoder && !gitOnly && !input.peerCoder && !input.branches && !input.syncResume && pc.wantsPreCheck(app, run)) {
    pre = await pc.runPreCheck(app, { run, task: `${input.task}${itemBrief}`, spaces, cwd, worktrees, repos: repos.map((r, i) => ({ id: r.id, name: r.name, dir: workDirOf(worktrees[i]) })), signal: ctx.signal, event: ctx.event });
  }
  if (pre && !continueFrom) coderTask = `${coderTask}\n\n${pc.preCheckText(pre, "coder")}`;
  // The design (designs/work.ts): written and confirmed before a new delegation's first round codes,
  // when it is worth one; the round ends while it waits. Coding goes by an approved own design or
  // someone else's taken as the baseline; without one the coder hands in a change description.
  const dw = await import("../designs/work.ts");
  if (!continueFrom && !retried && !ranBefore && !skipCoder && !gitOnly && !input.peerCoder && !input.branches && !input.syncResume) {
    const stage = await dw.designStage(app, { run, task: [`${input.task}${itemBrief}`, pre ? pc.preCheckText(pre, "design") : ""].filter(Boolean).join("\n\n"), spaces, cwd, signal: ctx.signal, event: ctx.event, pre });
    if (stage.wait) {
      ctx.event("status", { phase: "design", text: "方案已交，等确认后再编码（这一轮先结束，不占并发）" });
      return { verdict: "awaiting-design" };
    }
  }
  const coding = !input.branches && !skipCoder && !input.peerCoder && !gitOnly;
  const going = coding ? dw.goesBy(app, rootRunId) : null;
  if (going && !continueFrom) coderTask = `${coderTask}\n\n${dw.designCoderText(app, going)}`;
  // Without a design to go by, the coder describes what it changed at the end (submit_design).
  const describes = coding && !going && dw.ensureDerived(app, getRun(app, rootRunId)).origin === "derived";
  if (input.peerCoder && !input.peerFinished && !skipCoder) {
    // The other device's Agent codes now; the run ends so it holds no slot meanwhile.
    ctx.event("status", { text: `工作区已准备好，等设备 ${input.peerCoder.caller} 的外部 Agent 编码（code_workspace，run_id=${run.id}）` });
    ctx.output({ verdict: "awaiting-peer-code" });
    return { verdict: "awaiting-peer-code" };
  }
  // The host synced before coding: the coder need not (and in its sandbox often cannot) fetch or pull.
  const beforeCodingSync = [synced?.summary, ...roundSyncReport(app, run.id).map(x => x.summary)].filter(Boolean).join("\n");
  if (beforeCodingSync && !skipCoder) {
    const heads = worktrees.map((w) => `${multi ? `${w.space}：` : ""}现在的 HEAD ${git(w.path, ["rev-parse", "HEAD"]).stdout.trim()}`).join("\n");
    coderTask = `${coderTask}\n\n## 宿主已做的 Git 同步\n\n${[beforeCodingSync, heads].filter(Boolean).join("\n")}\n\n拉取、合并、变基用 sync_branch，不要自己 fetch / pull / merge；推送仍由宿主做。`;
  }
  // What the owner added while this round waited in the queue.
  const early = input.branches || skipCoder || input.peerCoder ? [] : pendingNotes(app, run.id);
  if (early.length) {
    coderTask = `${coderTask}\n\n${notesText(early, app.config.timezone)}`;
    markNotesDelivered(app, run.id, early);
  }
  // The failed attempt finished coding and stopped later (checks, review): only those are redone.
  // A failed run retried, or this run started again after a restart once its coder had finished.
  const coded = retried && typeof retried.output.coderSummary === "string" && retried.output.coderAI ? retried.output : ranBefore ? run.output : null;
  if (coded) {
    ctx.output({ coderSummary: coded.coderSummary, coderAI: coded.coderAI, coderAgent: coded.coderAgent, coderSessionId: coded.coderSessionId });
    ctx.event("status", { text: `上一次尝试已经写完代码，这次从检查和评审接着做` });
  }
  if (input.peerFinished) ctx.output({ coderSummary: input.task, coderAI: { profile: `peer:${input.peerCoder?.caller ?? "?"}`, model: input.peerCoder?.model } });
  let coderReply: string;
  try {
    coderReply = input.branches ? branchSummary(worktrees) : skipCoder ? synced?.summary ?? "" : gitOnly ?? (input.peerFinished ? input.task : coded ? String(coded.coderSummary) : await code());
  } catch (error) {
    if (activeBranchSync(app, rootRunId)?.stopped) return pauseBranchSync();
    if (!ctx.signal.aborted && !(error instanceof ResumeRunAt) && error instanceof Error && error.message !== "CANCELLED") {
      const stops = await import("./code-stops.ts");
      // A spent quota, by the owner's setting: the round goes back to the queue until it resets and goes
      // on from here by itself (as after a restart), a few times in a row at most.
      const plan = stops.quotaPlan(app, getRun(app, run.id), error);
      // Why, in a sentence, with the other delegations the same cause stopped (code-stops.ts); the backend's own words stay on the run page.
      stops.notifyCodeStop(app, run, error, owner, plan);
      if (plan && "wait" in plan) {
        ctx.output({ quotaWait: plan.wait });
        ctx.event("status", { phase: "coder", text: `AI 额度用完，这一轮先停着，${localStamp(plan.wait.until, app.config.timezone, { short: true })} 再接着做（第 ${plan.wait.tries} 次等；工作区和已提交的改动都留着）` });
        throw new ResumeRunAt(Date.parse(plan.wait.until));
      }
    }
    throw error;
  }
  if (activeBranchSync(app, rootRunId)?.stopped) return pauseBranchSync();
  if (gitOnly) ctx.output({ coderSummary: gitOnly });
  // What Git brought in before coding goes to the reviewers too, not only the conflicts.
  if (synced?.report || (synced?.summary && !skipCoder)) coderReply = `${coderReply}\n\n## Git 同步\n\n${[synced.summary, synced.report].filter(Boolean).join("\n\n")}`.trim();
  const midRound = [...[...priorSyncRuns.keys()].reverse().flatMap(id => roundSyncReport(app, id)), ...roundSyncReport(app, run.id)];
  if (midRound.length && !coded) coderReply += `\n\n## Git 带进来的改动\n\n${midRound.flatMap(x => [x.summary, x.report]).filter(Boolean).join("\n\n")}`;
  if (input.branches || skipCoder || synced || midRound.length) ctx.output({ coderSummary: coderReply });
  // Whose branch this is decides what the review's end asks of the owner (review-chain.ts).
  if (input.branches && input.othersWork === undefined) ctx.output({ othersWork: authoredByOthers(worktrees.map((wt) => ({ ...wt, repo: findSpace(app, wt.space)?.rootPath }))) });
  async function pauseBranchSync() {
    const active = activeBranchSync(app, rootRunId)!;
    const { label, conflicts } = active.stopped!;
    const space = active.request.space;
    const path = worktrees.find(wt => wt.space === space)!.path;
    setRunOutput(app, rootRunId, { worktrees, syncPending: [{ space, kind: "sync", label, conflicts }] });
    ctx.output({ verdict: "sync-conflict" });
    if (ctx.signal.aborted) throw new Error("已取消，Git 冲突保留待继续");
    reportSyncStop([{ space, label, conflicts, path }]);
    return { verdict: "sync-conflict" };
  }
  async function syncPhase(): Promise<"stopped" | { summary: string; report: string; conflicts: number } | null> {
    if (input.branches) return null;
    // Every coding round starts from the target branch's latest commits on origin, asked or not:
    // coding on an old commit leaves the work to be merged by hand later. Nothing to pull, no trace.
    const implicit = !input.skipImplicitSync && !input.sync && !hasBranchSyncRequests(app, rootRunId) && !input.syncResume && !input.moveToTarget && !input.syncOnly && !retryOf && !run.input.restarted && !run.output.coderStartedAt && !input.peerFinished && worktrees.some((w) => w.targetBranch);
    const cs = await import("./branch/code-sync.ts");
    const unfinished = worktrees.some((w) => cs.syncInProgress(w.path));
    const req: BranchSync | undefined = (inlineSync ? undefined : input.sync) ?? (implicit ? { pull: true } : unfinished ? { fetch: false } : undefined);
    if (!req && !input.syncResume && !input.moveToTarget) return null;
    type Pending = { space: string; kind: "sync" | "move"; start?: string; label: string; conflicts: string[] };
    const before = ((getRun(app, rootRunId).output.syncPending ?? []) as Pending[]);
    const pending: Pending[] = [];
    const lines: string[] = [];
    const reports: string[] = [];
    let conflicts = 0;
    for (const [i, wt] of worktrees.entries()) {
      const root = repos[i].rootPath!;
      wt.start ??= wt.base;
      const syncBefore = git(wt.path, ["rev-parse", "HEAD"]).stdout.trim();
      const resolver = resolverFor(wt);
      const status = (text: string) => ctx.event("status", { text: `${multi ? `${wt.space}：` : ""}${text}` });
      let steps: import("./branch/code-sync.ts").SyncStep[] = [];
      let stopped: import("./branch/code-sync.ts").SyncState | null = null;
      const was: Pending | undefined = before.find((p) => p.space === wt.space) ?? (cs.syncInProgress(wt.path) ? { space: wt.space, kind: "sync", label: `继续未完成的 ${cs.syncInProgress(wt.path)}`, conflicts: [] } : undefined);
      if (input.syncResume) {
        if (!was) continue;
        const from = git(wt.path, ["rev-parse", "HEAD"]).stdout.trim();
        const found: string[] = [];
        stopped = await cs.finishSync(wt.path, was.label, resolver, found);
        if (!stopped && was.kind === "move") { cs.popWip(wt.path); wt.start = was.start ?? wt.start; }
        if (!stopped && cs.hasSyncStash(wt.path)) stopped = await cs.popStash(wt.path, resolver);
        steps = [{ label: `${was.label}（${input.syncAssistantNote ? "按助手说明重试" : "本人处理后继续"}）`, from, to: git(wt.path, ["rev-parse", "HEAD"]).stdout.trim(), conflicts: [...new Set([...was.conflicts, ...found])] }];
        if (stopped) pending.push({ ...was, label: stopped.label, conflicts: stopped.conflicts });
      } else if (input.moveToTarget) {
        const m = await cs.moveToTarget(root, wt, resolver, input.moveToTargetMode ?? "merge");
        if (!m.moved) { lines.push(`${wt.space}：已经在 ${wt.targetBranch} 的最新提交上`); continue; }
        steps = [{ label: `移到 ${wt.targetBranch} 的最新提交 ${m.start!.slice(0, 8)}`, from: m.start!, to: git(wt.path, ["rev-parse", "HEAD"]).stdout.trim(), conflicts: m.conflicts ?? [] }];
        if (m.stopped) { stopped = m.stopped; pending.push({ space: wt.space, kind: "move", start: m.start, label: m.stopped.label, conflicts: m.stopped.conflicts }); }
        else wt.start = m.start;
      } else if (req && (!req.space || req.space === wt.space)) {
        // A branch omem cut also takes in what landed on the branch it was cut from; a branch the
        // person picked (a release branch, say) only follows its own remote.
        const autoBase = implicit && wt.cutFrom ? cs.implicitBase(root, wt.cutFrom) : null;
        const r = await cs.syncWorktree(root, wt, { ...req, ...(autoBase ? { onto: autoBase } : {}) }, resolver, status);
        steps = r.steps;
        if (r.stopped) { stopped = r.stopped; pending.push({ space: wt.space, kind: "sync", label: r.stopped.label, conflicts: r.stopped.conflicts }); }
      }
      if (!stopped) {
        cs.settleDiffBase(wt);
        const at = git(wt.path, ["rev-parse", "HEAD"]).stdout.trim();
        // On a work branch a sync that changed nothing keeps the last one: HEAD then holds coding, not synced commits.
        if (!wt.commits || at !== syncBefore) wt.syncHead = at !== wt.start ? at : undefined;
      }
      for (const st of steps) {
        conflicts += st.conflicts.length;
        lines.push(`${multi ? `${wt.space}：` : ""}${st.label}${st.conflicts.length ? `，解决了 ${st.conflicts.length} 个冲突文件` : ""}`);
      }
      const rep = cs.conflictReport(wt.path, steps);
      if (rep) reports.push(multi ? `### ${wt.space}\n\n${rep}` : rep);
    }
    if (implicit && !conflicts && !pending.length && !lines.length) return null;
    // Later rounds read the worktrees (their start and sync commits) from the first run.
    ctx.output({ worktrees });
    if (rootRunId !== run.id) setRunOutput(app, rootRunId, { worktrees });
    setRunOutput(app, rootRunId, { syncPending: pending.length ? pending : null });
    for (const l of lines) ctx.event("status", { text: l });
    if (pending.length) {
      reportSyncStop(pending.map(p => ({ ...p, path: worktrees.find(w => w.space === p.space)!.path })));
      ctx.output({ coderSummary: lines.join("\n") });
      return "stopped";
    }
    return { summary: lines.join("\n"), report: reports.join("\n\n"), conflicts };
  }
  function reportSyncStop(left: (CodeSyncConflict & { path: string })[]) {
    const current = getRun(app, run.id);
    if (codeAssistantFor(app, current)) {
      ctx.output({ verdict: "sync-conflict", syncConflict: left.map(({ space, label, conflicts }) => ({ space, label, conflicts })), reviewAskId: null });
    } else {
      const ask = askSyncConflict(app, current, chain ? reportConversation(app, chain, current) : null, left);
      ctx.output({ verdict: "sync-conflict", reviewAskId: ask.id });
    }
  }
  function resolverFor(wt: WorktreeRef): import("./branch/code-sync.ts").Resolver {
    return async (files, label) => {
      ctx.event("status", { text: `${label}：${files.length} 个文件有冲突，交给编码 Agent 解决（${files.slice(0, 8).join("、")}${files.length > 8 ? "…" : ""}）` });
      await runRole(app, {
        role: "coder",
        execution: input.execution,
        spaceId: run.spaceId!,
        spaces,
        task: [conflictTask(wt, files, label, String(getRun(app, rootRunId).input.task ?? input.task)), ...conflictContext(), lessonsText(app, [wt.space])].filter(Boolean).join("\n\n"),
        runId: run.id,
        cwd: workDirOf(wt),
        worktrees: [wt],
        signal: ctx.signal,
        onEvent: (e) => ctx.event(e.type, { ...e, phase: "coder" }),
      });
    };
  }
  async function code() {
    if (!run.output.coderStartedAt) ctx.output({ coderStartedAt: new Date().toISOString() });
    const prior = priorCodingRun(app, run, rootRunId, (input as { resumeSessionId?: string }).resumeSessionId);
    // Back from waiting for a spent quota (code-stops.ts quotaPlan): the round goes on like one a restart cut off.
    let waited = !!run.output.quotaWait;
    const interrupted = !!run.input.restarted || !!retried || waited;
    const goingAgain = async () => {
      if (!waited) return;
      waited = false;
      ctx.output({ quotaWait: null });
      (await import("./code-stops.ts")).noteCodeResumed(app, run, owner);
    };
    /** A weaker model took the round over for a spent quota or a full queue (runner.ts `quotaSwitch`): said once per model. */
    const switchedTo = new Set<string>();
    const onCoderEvent = (e: import("../../kernel/agent/types.ts").AgentEvent) => {
      ctx.event(e.type, { ...e, phase: "coder" });
      // Its first tool call: the model is working, so the quota is back.
      if (e.type === "tool" && waited) void goingAgain().catch(() => {});
      const to = e.type === "status" && e.failover?.belowFloor ? String(e.failover.to ?? "") : "";
      if (to && !switchedTo.has(to)) {
        switchedTo.add(to);
        const cause = e.type === "status" && e.failover?.belowFloor === "busy" ? "busy" : "quota";
        void import("./code-stops.ts").then((m) => m.noteCodeSwitched(app, run, owner, to, cause)).catch((error) => console.warn(`[omem] 换模型接着编码的记录没写上：${(error as Error).message}`));
      }
    };
    const attempt = codingAttemptOf(run) ?? (retried ? codingAttemptOf(retried) : undefined);
    const resumed = (input as { restarted?: { sessionId?: string; profileId?: string } }).restarted;
    let resumeCoder = attempt?.sessionId ?? resumed?.sessionId ?? (input as { resumeSessionId?: string }).resumeSessionId;
    const resumeAI = attempt?.ai ?? (resumed?.profileId ? { profile: resumed.profileId } : prior?.output.coderAI as CodingAI | undefined);
    if (!interrupted && input.execution && (input.execution.profile !== (prior?.input.execution as CodeInput["execution"])?.profile ||
      input.execution.model !== (prior?.input.execution as CodeInput["execution"])?.model ||
      input.execution.effort !== (prior?.input.execution as CodeInput["execution"])?.effort)) resumeCoder = undefined;
    const previousSession = resumeCoder;
    if (resumeCoder && prior && !interrupted) {
      // Every call of a resumed round carries the session's whole history (files read, checks, earlier
      // rounds): past the limit a new session reads the branch instead.
      const held = prior.output.coderContext as { used: number; size: number } | undefined;
      const limit = app.config.sessions.codeResumeMaxTokens;
      if (resumeCoder && held && held.used > limit) {
        resumeCoder = undefined;
        ctx.event("status", { phase: "coder", text: `上一轮的编码会话已有 ${Math.round(held.used / 1000)}K 上下文（超过 ${Math.round(limit / 1000)}K），这一轮换新会话，从工作分支接着做` });
      }
    }
    const runCoder = async (task: string, resumeSessionId?: string, ai?: CodingAI, startup = false) => {
      const recoveryTask = () => {
        const current = getRun(app, run.id);
        const within = interrupted || !!codingAttemptOf(current) || !startup;
        if (!within && !prior && !continueFrom) return task;
        const progress = recoveryBrief(app, rootRunId, current, worktrees, retried ?? prior);
        const brief = within && taskMode && progress.taskCount ? `接着做被中断的本轮，不重新拆原任务。${where}${startup ? `\n\n${syncFirst}` : `\n\n${task}`}` : startup ? [syncFirst, freshTask].filter(Boolean).join("\n\n") : task;
        return `${brief}\n\n${progress.markdown}`;
      };
      const result = await runRole(app, {
      role: "coder",
      addTools: ["sync_branch", ...(nameable.size ? ["name_work_branch"] : []), ...(taskMode ? ["plan_tasks", "finish_task", "report_task", "ask_reviewer", ...(app.config.agents.autoAdvance.parallelCoders ? ["dispatch_tasks"] : [])] : []), "attach_artifact", "report_tests", ...(describes ? ["submit_design"] : [])],
      execution: input.execution,
      spaceId: run.spaceId!,
      spaces,
      task: withAnswers(interrupted && startup ? recoveryTask() : withLessons(task)),
      runId: run.id,
      cwd,
      worktrees,
      worktreeAccess: "commit",
      signal: ctx.signal,
      resumeSessionId,
      codingRecovery: { resumeAI: ai, freshTask: () => withAnswers(withLessons(recoveryTask())), onSession: value => ctx.output({ coderAttempt: value }), quotaSwitch: app.config.agents.autoAdvance.codeOnQuota === "switch" },
      persistSession: true,
      artifacts: true,
      onEvent: onCoderEvent,
      // A member's style-only delegation edits files only inside a sandbox (as a member's prototype does).
      ...(guards.some((g) => g.memberSandbox) && owner !== OWNER ? { requireSandbox: true } : {}),
      });
      await goingAgain();
      ctx.output({ coderProgress: truncate(replyOf(result), 3500), ...(result.sessionId ? { coderAttempt: { ai: result.ai, sessionId: result.sessionId } } : {}) });
      return result;
    };
    const withLessons = (text: string) => [text, lessonsText(app, repos.map(r => r.id))].filter(Boolean).join("\n\n");
    const withAnswers = (text: string) => [text, codeQuestionAnswers(app, rootRunId, run.id)].filter(Boolean).join("\n\n");
    // A new session on a later round has not seen the original task: give it along with this round's.
    const first = continueFrom && !retried ? String(getRun(app, rootRunId).input.task ?? "") : "";
    // …and what the earlier rounds did, which it reads from the branch rather than from their history.
    const before = String(prior?.output.coderSummary ?? "");
    const commits = worktrees.map((wt) => {
      const log = git(workDirOf(wt), ["log", "--oneline", "-30", `${wt.commits ? changeBase(workDirOf(wt), wt) : wt.start ?? wt.base}..HEAD`]);
      return log.ok && log.stdout.trim() ? `${multi ? `${wt.space}：\n` : ""}${log.stdout.trim()}` : "";
    }).filter(Boolean).join("\n\n");
    // …and the check before coding, which came with the first round's task.
    const checked = (await import("./checks/pre-check.ts")).preCheckOf(app, rootRunId);
    const freshTask = first ? [
      `# 原始任务\n\n${first}${checked ? `\n\n${(await import("./checks/pre-check.ts")).preCheckText(checked, "coder")}` : ""}${going ? `\n\n${dw.designCoderText(app, going)}` : ""}`,
      `# 之前各轮已经做的\n\n这是一个新会话。之前各轮的改动都在工作区里${commits ? `，工作分支上的提交：\n\n${fence("", commits)}` : ""}\n\n需要时用 git log / git diff 看具体改动，不要重做。${before ? `\n\n上一轮编码 Agent 的说明：\n\n${truncate(before, 4000)}` : ""}`,
      coderTask,
    ].join("\n\n") : coderTask;
    // A task-driven round may hand groups of its tasks to helpers coding beside it (code-helpers.ts).
    const helpers = taskMode && app.config.agents.autoAdvance.parallelCoders ? await import("./code-helpers.ts") : null;
    helpers?.registerRound(app, run.id, {
      signal: ctx.signal,
      event: ctx.event,
      worktrees,
      repos,
      execution: input.execution,
      spaces,
      where: (dir, wt) => {
        const command = commandFor(repos.find((r) => r.id === wt.space)!);
        return `## 工作区\n\n${wt.space}：${dir}（独立的 worktree）${command ? `\n检查命令：${command}` : ""}\n\n${lessonsText(app, [wt.space])}`;
      },
    });
    // …and its tasks are verified while it codes on, what is not fixed coming back to it (code-overlap.ts).
    const overlap = taskMode ? await import("./branch/code-overlap.ts") : null;
    overlap?.openRound(app, run.id, { event: ctx.event, signal: ctx.signal });
    let coder: Awaited<ReturnType<typeof runCoder>>;
    let reply: string;
    const closeBranchSync = openBranchSyncRound(branchSyncRound);
    const syncFirst = takeBranchSyncSteering(app, run.id);
    const marks = await Promise.all(guards.map(async (g) => ({ g, start: await g.start(worktrees) })));
    try {
      coder = await runCoder([syncFirst, coderTask].filter(Boolean).join("\n\n"), resumeCoder, resumeAI, true);
      if (previousSession && coder.sessionId && previousSession !== coder.sessionId)
        await retireRecordedSession(app, previousSession, e => ctx.event(e.type, { ...e, phase: "coder" }));
      // What the owner added while it worked and it did not pick up at an omem tool call: one more turn
      // in the same session, before the checks (code-steer.ts).
      reply = replyOf(coder);
      while (!ctx.signal.aborted) {
        const notes = pendingNotes(app, run.id);
        const sync = takeBranchSyncSteering(app, run.id);
        if (!notes.length && !sync) break;
        markNotesDelivered(app, run.id, notes);
        ctx.event("status", { phase: "coder", text: `把 ${notes.length} 条本人补充交给编码 Agent，接着改` });
        coder = await runCoder([sync, notes.length ? notesText(notes, app.config.timezone) : ""].filter(Boolean).join("\n\n"), coder.sessionId, coder.ai);
        reply = `${reply}\n\n## 按本人补充继续\n\n${replyOf(coder)}`;
      }
      // Its turn is over: the checks verify what it finished; what is not fixed, what a second look found
      // meanwhile and what it has not got to come back in the same session, for up to FOLLOW_UPS more
      // turns while each one gets something done (a task finished or reported, the code changed).
      const { listTasks } = await import("./tasks/code-tasks.ts");
      const progress = () => JSON.stringify([
        overlap ? listTasks(app, rootRunId).filter((t) => t.coderRun === run.id).map((t) => [t.seq, t.state]) : [],
        worktrees.map((wt) => `${git(workDirOf(wt), ["rev-parse", "HEAD"]).stdout}${git(workDirOf(wt), ["status", "--porcelain"]).stdout}`),
      ]);
      let mark = progress();
      for (let i = 0, moved = true; overlap && !ctx.signal.aborted && !activeBranchSync(app, rootRunId); i++) {
        const more = i < FOLLOW_UPS && moved && !!coder.sessionId;
        const back = await overlap.settleTurn(app, run.id, more);
        if (!more || !back || ctx.signal.aborted) break;
        const notes = pendingNotes(app, run.id);
        if (notes.length) markNotesDelivered(app, run.id, notes);
        ctx.event("status", { phase: "coder", text: back.includes("## 这一轮还没做的项") ? "这一轮还有项没做，让编码 Agent 在同一会话里接着做" : "把评审的反馈交给编码 Agent，在这一轮接着改" });
        coder = await runCoder([back, notes.length ? notesText(notes, app.config.timezone) : ""].filter(Boolean).join("\n\n"), coder.sessionId, coder.ai);
        reply = `${reply}\n\n## 接着做\n\n${replyOf(coder)}`;
        const now = progress();
        moved = now !== mark;
        mark = now;
      }
      // A guarded turn that went past the module's limits (files outside fixPaths) was undone: done again, or the round stops.
      for (const { g, start } of marks) {
        while (!ctx.signal.aborted) {
          const verdict = await g.after(app, rootRunId, start);
          if (!verdict) break;
          ctx.event("status", { phase: "coder", text: verdict.status });
          if ("stop" in verdict) throw new Error(verdict.stop);
          coder = await runCoder(verdict.retry, coder.sessionId, coder.ai);
          reply = `${reply}\n\n## 回退后重做\n\n${replyOf(coder)}`;
        }
      }
      await closeBranchSync();
      if (!activeBranchSync(app, rootRunId)) for (const wt of worktrees) await receiveMemberGit(app, run.id, wt.space, wt.path, run.title);
    } finally {
      await closeBranchSync();
      // The helpers finish, and what they committed is picked onto the work branch (conflicts to the coder).
      if (helpers) helperRuns = await helpers.joinHelpers(app, run.id, (wt, files, label) => resolverFor(wt)(files, label), !!activeBranchSync(app, rootRunId));
      await overlap?.closeRound(app, run.id);
    }
    if (helperRuns.length) reply = `${reply}\n\n## 编码助手\n\n${helperRuns.map((id) => { const h = getRun(app, id); return `- ${h.title}：${h.status === "done" ? truncate(String(h.output.answer ?? ""), 600) : `没做完（${h.error ?? h.status}）`}`; }).join("\n")}`;
    ctx.output({ coderSummary: reply.trim(), ...(activeBranchSync(app, rootRunId) ? {} : { coderAI: coder!.ai }), coderAgent: coder!.profileId, coderSessionId: coder!.sessionId, coderContext: coder!.contextUsage });
    return reply;
  }

  const results: RepoResult[] = [];
  const { roundCommitFiles } = await import("./branch/code-branch.ts");
  const pendingCommits = worktrees.map(wt => coded ? [] : roundCommitFiles(wt));
  const diffs: string[] = [];
  for (const [i, repo] of repos.entries()) {
    const wt = worktrees[i];
    const command = commandFor(repo);
    let check: Check | null = null;
    if (command && !taskMode && !skipCoder) {
      ctx.event("status", { text: `运行检查${multi ? `（${repo.id}）` : ""}：${command}` });
      check = await repositoryCommand(app, run, wt, command, ctx.signal);
    }
    if (wt.commits) {
      // Whatever is left uncommitted becomes this round's last commit; then it goes onto the branch.
      const round = Number(run.input.round ?? 1);
      const settled = settleRound(repo.rootPath!, wt, `${truncate(run.title, 60)}（第 ${round} 轮没提交的改动）`, { commit: !coded, files: pendingCommits[i] });
      const tell = (text: string) => ctx.event("status", { text: `${multi ? `${repo.id}：` : ""}${text}` });
      if (settled.committed) tell(`把没提交的改动提交为 ${settled.committed.slice(0, 8)}`);
      if (settled.left?.length) tell(`归属拿不准的剩余改动留在工作区，不自动提交：${settled.left.join("；")}`);
      if (settled.renamed) tell(`分支 ${settled.renamed} 改名为 ${settled.branch}`);
      if (settled.followed) tell(`${settled.followed} 已快进到 ${settled.branch} 的最新提交`);
      if (settled.followError) {
        tell(settled.followError);
        notify(app, { userId: owner, title: `提交没能放回分支：${workName}`, body: `${inRound}${settled.followError}`, link: `#/runs/${run.id}` });
      }
      ctx.output({ worktrees });
      if (rootRunId !== run.id) setRunOutput(app, rootRunId, { worktrees });
      // The check ran on the tree this commit holds (what was left uncommitted is in it now).
      if (check) check.commit = git(wt.path, ["rev-parse", "HEAD"]).stdout.trim() || undefined;
    } else git(wt.path, ["add", "-A"]);
    check = await checkLessons(app, repo.id, workDirOf(wt), lessonBases[repo.id], wt.commits ? "HEAD" : "", check);
    if (check && wt.commits) check.commit = git(workDirOf(wt), ["rev-parse", "HEAD"]).stdout.trim() || undefined;
    if (check) ctx.event("check", { ...check, space: repo.id });
    const range = changeRange(wt);
    const diff = git(wt.path, ["diff", "--no-color", ...range]).stdout;
    const stat = git(wt.path, ["diff", "--stat", ...range]).stdout.trim();
    writeFileSync(patchFile(app, run.id, repo.id), diff);
    const ignored = ignoredAdded(wt);
    results.push({ space: repo.id, diffStat: stat, diffBytes: diff.length, check, ...(ignored.length ? { ignored } : {}), ...(wt.commits ? { base: range[0] } : {}) });
    if (diff.trim()) diffs.push(multi ? `### ${repo.id}\n\n${fence("diff", diff)}` : fence("diff", diff));
  }
  const statText = results.filter((r) => r.diffStat).map((r) => (multi ? `[${r.space}]\n${r.diffStat}` : r.diffStat)).join("\n\n");
  ctx.output({ repos: results, diffStat: statText, diffBytes: results.reduce((n, r) => n + r.diffBytes, 0), check: multi ? undefined : results[0].check });
  if (taskMode) {
    const tasks = await import("./tasks/code-tasks.ts");
    // The coder did not split: the whole task is one.
    if (!tasks.listTasks(app, rootRunId).length) {
      const t = tasks.addTask(app, rootRunId, { title: run.title, doneWhen: "", kind: "build", state: "coding" }, "host");
      tasks.updateTask(app, rootRunId, t.seq, { coderRun: run.id });
    }
    const { checkpoint, finished } = tasks.settleCodingRound(app, rootRunId, run.id, worktrees, Number((input as { round?: number }).round ?? 1), helperRuns);
    if (checkpoint) ctx.event("status", { text: `检查点 ${checkpoint.seq}：${finished.length ? `完成 ${finished.map(tasks.taskLabel).join("、")}` : "这一轮没有完成的修改项"}` });
  }
  // Only Git work on a work branch: its commits are on the branch already, and what came in is not this work to review.
  if (skipCoder && worktrees.some((w) => w.commits)) {
    const said = truncate(synced && typeof synced === "object" ? synced.summary : coderReply, 600);
    // Work driven by tasks that was done: its confirm card was taken back when this round was queued; it comes again after a full check.
    if (taskWork) {
      const conflicts = midRound.reduce((n, x) => n + x.conflicts, synced && typeof synced === "object" ? synced.conflicts : 0);
      const after = await (await import("./code-loop.ts")).confirmAfterSync(app, run.id, conflicts, { runId: run.id, signal: ctx.signal, event: ctx.event });
      if (after) {
        // Approved again: the confirm card that just went out says it; this stays a line in the web's list.
        notify(app, { userId: owner, title: `${after.title}：${workName}`, body: [said, after.text].filter(Boolean).join("\n\n"), link: `#/runs/${run.id}`, runId: run.id, ...(after.verdict === "approved" ? { urgency: "silent" as const } : {}) });
        return { verdict: after.verdict };
      }
    }
    ctx.output({ verdict: "synced" });
    // Nothing here for the owner to do; the assistant that asked for the work reports it in its conversation (code-chain.ts).
    const reported = !!(await import("./tasks/code-chain.ts")).codeAssistantFor(app, getRun(app, run.id));
    notify(app, { userId: owner, title: `同步完成：${workName}`, body: said, link: `#/runs/${run.id}`, runId: run.id, ...(reported ? { urgency: "silent" as const } : {}) });
    return { verdict: "synced" };
  }
  if (!diffs.length && !taskMode) {
    // Only Git work (a merge, a pull): its commits are what gets applied, by fast-forward.
    if (worktrees.some((w) => w.syncHead)) {
      ctx.output({ verdict: "synced" });
      notify(app, { userId: owner, title: `同步完成，可以应用：${workName}`, body: truncate(synced && typeof synced === "object" ? synced.summary : coderReply, 600), link: `#/runs/${run.id}` });
      return { verdict: "synced" };
    }
    notify(app, { userId: owner, title: `${input.branches ? "分支相对基线没有改动" : "交办未产生改动"}：${workName}`, body: `${inRound}${truncate(coderReply, 400)}`, link: `#/runs/${run.id}` });
    return { verdict: "no-changes" };
  }
  // The same change moved onto a newer target without conflicts: the last review still holds.
  if (input.moveToTarget && synced && typeof synced === "object" && !synced.conflicts) {
    const previous = chain?.rounds.filter((id) => id !== run.id).map((id) => getRun(app, id)).at(-1);
    ctx.output({ verdict: previous?.output.verdict ?? null, reviewSkipped: "改动没变，只是移到了目标分支的最新提交上，沿用上一轮的评审" });
    notify(app, { userId: owner, title: `已移到目标分支最新提交，可以应用：${workName}`, body: truncate(synced.summary, 600), link: `#/runs/${run.id}` });
    return { verdict: String(previous?.output.verdict ?? "moved") };
  }

  // What changed becomes searchable (spaces wt-…) for the reviewer and afterwards.
  const indexed: string[] = [];
  for (const [i, r] of results.entries()) {
    if (!r.diffBytes) continue;
    try {
      indexed.push((await indexWorktree(app, run.id, worktrees[i])).space);
    } catch (e) {
      ctx.event("status", { text: `${r.space} 的改动没能建索引：${(e as Error).message}` });
    }
  }
  ctx.output({ indexedSpaces: indexed });

  if (taskMode) {
    const { taskReview } = await import("./code-loop.ts");
    return taskReview(app, run.id, { runId: run.id, signal: ctx.signal, event: ctx.event });
  }
  const { planReview, refineReviewPlan } = await import("./review/review.ts");
  const previousPlan = chain?.rounds.filter((id) => id !== run.id).map((id) => getRun(app, id).output.reviewPlan as ReviewPlan | undefined).filter(Boolean).at(-1);
  // The owner's choice for this round on (read now: it may have been set while the round coded).
  const owned = (getRun(app, run.id).input as { roundReview?: RoundReview }).roundReview;
  const ownerSays = !!(owned?.tier || owned?.checks?.length);
  let plan = planReview(app, reviewMetrics(worktrees, results, input.task, app), ownerSays
    ? { tier: owned!.tier ?? input.reviewTier, extraChecks: owned!.checks?.length ? [] : input.reviewChecks, only: owned!.checks }
    : { tier: input.reviewTier, extraChecks: input.reviewChecks, previous: previousPlan });
  if (ownerSays) {
    plan = { ...plan, confirmPlan: false, reasons: [...plan.reasons, `本人指定这一轮起的评审：${owned!.checks?.length ? `只做 ${plan.checks.join("、")}` : `「${plan.tierName}」档`}${owned!.split === false ? "，不拆需求" : ""}`] };
  } else if (input.peerReviewer) {
    // The outside Agent reviews and nobody here rules: no triage, no lead, no plan to confirm.
    plan = { ...plan, lead: false, confirmPlan: false, rotateModels: false, reasons: [...plan.reasons, `由设备 ${input.peerReviewer.caller} 的外部 Agent 评审`] };
  } else if (!previousPlan && !guards.some((g) => g.reviewOnce)) {
    // Triage after coding: the owner's words on tiers and checks, review-lead's estimate, and with a
    // lead one step lighter when the change turned out small. Weighed once, on the first round.
    const estimate = getRun(app, run.id).output.reviewEstimate as ReviewEstimate | undefined;
    plan = await refineReviewPlan(app, plan, { task: input.task, diff: diffs.join("\n\n"), tierNamed: !!input.reviewTier, estimate }, (p) => askForReview(p, 90_000));
  } else if (input.reviewOnly?.length) {
    // Named by review-lead, or the checks whose findings the owner chose to fix (review-fix.ts).
    const only = plan.checks.filter((c) => input.reviewOnly!.includes(c));
    if (only.length) plan = { ...plan, checks: only, reasons: [...plan.reasons, `这一轮只复审要改的问题所在的评审项：${only.join("、")}（每 ${app.config.review.rereviewAllEvery} 轮全部重审）`] };
  }
  // A module's delegation reviewed once (a style-only one): the tier it was given, gone through once for the whole batch (no automatic second round).
  if (guards.some((g) => g.reviewOnce)) plan = { ...plan, maxRounds: 1, confirmPlan: false, reasons: [...plan.reasons, ...guards.flatMap((g) => g.reviewOnce ?? [])] };
  ctx.output({ reviewPlan: plan });
  const { askPlan, reviewRound } = await import("./review/review-chain.ts");
  if (input.peerReviewer) {
    // The run ends here so it holds no slot while the other device reviews; its last submission
    // queues the `review` run that rules (review-chain.ts, peerSubmitted).
    ctx.event("status", { text: `评审项「${plan.checks.join("、")}」等设备 ${input.peerReviewer.caller} 的外部 Agent 提交（review_task 取材料）` });
    ctx.output({ verdict: "awaiting-peer", reviewStage: "peer", reviewHeads: Object.fromEntries(worktrees.map(w => [w.space,w.tip])) });
    return { verdict: "awaiting-peer" };
  }
  if (plan.confirmPlan && !previousPlan) {
    const ask = askPlan(app, getRun(app, run.id), chain, plan);
    ctx.event("status", { text: `评审计划「${plan.tierName}」档等本人确认后开始` });
    ctx.output({ verdict: "awaiting-plan", reviewStage: "plan", reviewAskId: ask.id });
    return { verdict: "awaiting-plan" };
  }
  return reviewRound(app, run.id, { runId: run.id, signal: ctx.signal, event: ctx.event });
}
