import { seqFilter, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import { breaksText, listLessons } from "../code-lessons.ts";
import { repoLessonsForTask } from "../injection.ts";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import type { RoleName } from "../../../core/config.ts";
import { all, one, run as sql, dbBegun, dbTurn, dbLater, dbAfter } from "../../../core/db.ts";
import { git, gitAsync } from "../../../core/git.ts";
import { HttpError, json, now, truncate } from "../../../core/util.ts";
import { checkCommandOf, latestCheck, worktreesOf } from "../code.ts";
import { addRoundFeedback, takeRoundFeedback, type RoundReview } from "../code-steer.ts";
import {
  getTask, headsAt, lastRound, listTasks, setWorkState, tasksFromRuling, isLater, taskLabel, taskList, taskText, thirdFixText, updateTask, workRootOf, workState,
  type CodeTask, type LookState,
} from "../tasks/code-tasks.ts";
import type { Execution } from "../../../kernel/agent/execution.ts";
import { reviewContext, taskCheckBrief, TASK_RULING, crossFamilyExecution } from "../review/review-chain.ts";
import { checkBrief, checkLabel, independenceWarnings, isLook, namedReviewAI, lookBase, lookName, recordReview, reviewChecks, reviewPickAllowed, reviewFor, roundFindings, SEVERITY_LABEL, type LeadResult, type ReviewPlan } from "../review/review.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { addRunEvent, createRun, flushRunText, getRun, isStopping, runUser, setRunOutput, trackAbort, type Run, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { stageResult } from "../tasks/stage-results.ts";
import { readAgentSpec } from "../../../kernel/agent/prompt/specs.ts";
import { replyOf, type AgentEvent } from "../../../kernel/agent/types.ts";
import { retireRecordedSession } from "../../../kernel/agent/session/session-cleanup.ts";
import type { WorktreeRef } from "./worktree-index.ts";
import { reviewWorkspace, workDirOf } from "./workspaces.ts";

/**
 * Review overlapping the coding of a task-driven delegation (docs/v2/loops/coding/coding-loop.md §13 第四阶段):
 *
 * - a round's own tasks are verified while its coder codes on: once every task a check raised in
 *   this round is finished, that check verifies them; what is not fixed comes back to the coder in the
 *   same round (at its next omem tool call, or one more turn when its turn has ended);
 * - after a stage review, other models can look at the same stretch again (a second look: the check
 *   under its look name `<check>@复看`, on a model of `review.rotation` chosen once per work, its own
 *   session) while the next round fixes what the first look found; review-lead routes what it adds,
 *   and new tasks join the round coding then.
 *
 * Reviewers read a snapshot (a detached worktree at the commits under review), not the worktrees the
 * coder is editing. A check's session takes one turn at a time (`withCheck`).
 */

// ---- a check's session --------------------------------------------------------------------------

const turns = new Map<string, Promise<unknown>>();

/** One turn at a time in a check's session for this work (checks that share a session share the turn): verifying, answering the coder, looking again. */
export async function withCheck<T>(app: App, rootId: string, check: string, fn: () => Promise<T>): Promise<T> {
  const key = `${rootId}\n${(await workState(app, rootId)).sessions?.[check]?.group ?? check}`;
  const next = (turns.get(key) ?? Promise.resolve()).then(() => dbAfter(() => fn()), () => dbAfter(() => fn()));
  const tail = next.then(() => {}, () => {});
  turns.set(key, tail);
  void tail.then(() => {
    if (turns.get(key) === tail) turns.delete(key);
  });
  return next;
}

/** A check's session for this work, unless it has grown past the resume limit. */
export async function sessionOf(app: App, rootId: string, check: string) {
  const s = (await workState(app, rootId)).sessions?.[check];
  if (!s) return undefined;
  return s.used !== undefined && s.used > app.config.sessions.codeResumeMaxTokens ? undefined : s.id;
}
/** The session a stage review of these checks goes on in: the one the same first check led before; a check that sat in another's session starts afresh. */
export async function sessionFor(app: App, rootId: string, checks: string[]) {
  const s = (await workState(app, rootId)).sessions?.[checks[0]];
  return s && (s.group ?? checks[0]) === checks[0] ? await sessionOf(app, rootId, checks[0]) : undefined;
}
/** After a turn of a check (or of the checks sharing one session): its session is this one now, for whoever shares it. */
export async function keepSession(app: App, rootId: string, checks: string | string[], id: string | undefined, used: number | undefined, ai?: { profile: string; model?: string; effort?: string }) {
  if (!id) return;
  const before = (await workState(app, rootId)).sessions ?? {};
  const names = typeof checks === "string" ? Object.keys(before).filter((n) => n !== checks && before[n].id === before[checks]?.id).concat(checks) : checks;
  const shared = typeof checks === "string" ? before[checks] : checks.length > 1 ? { group: checks[0], ai } : undefined;
  const sessions = { ...before, ...Object.fromEntries(names.map((n) => [n, { id, ...(used !== undefined ? { used } : {}), ...(shared?.group ? { group: shared.group, ...(shared.ai ? { ai: shared.ai } : {}) } : {}) }])) };
  await setWorkState(app, rootId, { sessions });
  const kept = new Set(Object.values(sessions).map((s) => s.id));
  for (const old of new Set(names.flatMap((n) => before[n]?.id ?? []))) if (!kept.has(old)) { void dbTurn(() => retireRecordedSession(app, old, e => dbLater(() => addRunEvent(app, rootId, e.type, e))))
    .catch(e => console.warn("[omem] 登记旧评审会话清理失败：", (e as Error).message)); await dbBegun(); }
}

const aiText = (ai?: { profile: string; model?: string }) => (ai ? [ai.profile, ai.model].filter(Boolean).join(" · ") : "");

/**
 * How a check runs for this work: its role or spec, in its session; the owner's review AI for
 * `reviewer`; a second look on the model chosen for it.
 */
export async function checkArgs(app: App, rootId: string, check: string, run: Run) {
  const base = lookBase(check);
  const info = reviewChecks(app).find((c) => c.name === base);
  if (!info || info.missing) throw new HttpError(404, `评审项 ${base} 已经不在了`);
  const ai = isLook(check) ? (await workState(app, rootId)).lookAI?.[base] : undefined;
  const spec = info.builtin ? undefined : readAgentSpec(app, base);
  if (isLook(check) && !ai) throw new HttpError(409, `${check} 还没有选定模型`);
  // A check that sat in a shared session goes on in it, on the AI it runs on.
  const shared = (await workState(app, rootId)).sessions?.[check];
  const execution: Execution | undefined = ai
    ? { ...ai, source: "user", reason: "评审设置里的轮换模型：换模型复看" }
    : shared?.group && shared.ai && await sessionOf(app, rootId, check) ? { ...shared.ai, source: "auto", reason: "接着评审时的会话" }
    : namedReviewAI(run.input as Parameters<typeof namedReviewAI>[0], base)
      ?? await crossFamilyExecution(app, run.id, spec ? { spec } : { role: base as RoleName });
  return {
    role: (info.builtin ? base : "reviewer") as RoleName,
    ...(spec ? { spec } : {}),
    reviewCheck: true,
    ...(isLook(check) ? { checkName: check } : {}),
    ...(execution ? { execution } : { profileId: info.builtin ? app.config.agents.roles[base] : undefined }),
    resumeSessionId: await sessionOf(app, rootId, check),
    persistSession: true,
  };
}

type CheckTurn = { run: Run; task: string; cwd?: string; spaces: string[]; indexed: string[]; runId: string; signal: AbortSignal; onEvent: (e: AgentEvent) => void; addTools?: string[] };

/** One turn of a check for this work (checkArgs), its session kept for the next. */
export function runCheck(app: App, rootId: string, check: string, t: CheckTurn) {
  return withCheck(app, rootId, check, async () => {
    const worktrees = await worktreesOf(app, rootId);
    const res = await runRole(app, {
      ...await checkArgs(app, rootId, check, t.run),
      ...(t.addTools ? { addTools: t.addTools } : {}),
      spaceId: t.run.spaceId!,
      spaces: t.spaces,
      alsoRead: t.indexed,
      task: [t.task, await repoLessonsForTask(app, t.run, { repos: worktrees.map(w => w.space) })].filter(Boolean).join("\n\n"),
      runId: t.runId,
      ...reviewWorkspace(app, rootId, worktrees, t.cwd),
      signal: t.signal,
      onEvent: t.onEvent,
    });
    await keepSession(app, rootId, check, res.sessionId, res.contextUsage?.used);
    return res;
  });
}

/** What a check of this work may read, without the round's diff (that is reviewContext's). */
export async function checkScope(app: App, run: Run) {
  const rootId = await workRootOf(app, run.id);
  const worktrees = await worktreesOf(app, rootId);
  const input = run.input as { readSpaces?: string[]; itemId?: string };
  const { materialSpaces } = await import("../../../context/items/work/materials.ts");
  const spaces = [...new Set([run.spaceId!, ...worktrees.map((w) => w.space), ...(input.readSpaces ?? []), ...(input.itemId ? await materialSpaces(app, input.itemId, await runUser(app, run.id)) : [])])];
  const indexed = (run.output.indexedSpaces ?? (await getRun(app, rootId)).output.indexedSpaces ?? []) as string[];
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const multi = worktrees.length > 1;
  return { rootId, worktrees, workspace: reviewWorkspace(app, rootId, worktrees), multi, spaces, indexed, infos, label: (n: string) => checkLabel(infos, n) };
}

// ---- snapshots ------------------------------------------------------------------------------------

/**
 * The commits under review checked out where nobody edits them: a detached worktree per repository
 * under `base` (HEAD of each worktree, or `heads`), so a check reads what it judges while the coder
 * goes on in the work's own worktrees. `release` removes them.
 */
export async function snapshot(worktrees: WorktreeRef[], base: string, heads?: Record<string, string>, reuse = false) {
  mkdirSync(base, { recursive: true });
  const made: { from: string; path: string }[] = [];
  const dirs: Record<string, string> = {};
  const release = async () => {
    for (const m of made.splice(0)) await drop(m.from, m.path);
  };
  try {
    for (const wt of worktrees) {
      const from = workDirOf(wt);
      const at = heads?.[wt.space] ?? git(from, ["rev-parse", "HEAD"]).stdout.trim();
      const path = join(base, wt.space);
      if (reuse && existsSync(path) && git(path, ["rev-parse", "HEAD"]).stdout.trim() === at) {
        made.push({ from, path }); dirs[wt.space] = path; continue;
      }
      if (existsSync(path)) await drop(from, path);
      // No hooks: what a post-checkout hook does (installing, building) is not what reading needs.
      const r = git(from, ["-c", `core.hooksPath=${join(base, ".no-hooks")}`, "worktree", "add", "--detach", "--force", path, at]);
      if (!r.ok) throw new Error(`没能取出 ${wt.space} 的快照：${truncate(r.stderr.trim(), 300)}`);
      made.push({ from, path });
      dirs[wt.space] = path;
    }
  } catch (e) {
    await release();
    throw e;
  }
  return { dirs, cwd: worktrees.length > 1 ? base : dirs[worktrees[0].space], release };
}

/**
 * Remove a snapshot, never throwing. The check's agent may still be running there (a kept session's
 * process has it as its working directory, which Windows will not delete): tried again a few times later.
 */
async function drop(from: string, path: string, tries = 0) {
  await gitAsync(from, ["worktree", "remove", "--force", path]);
  try {
    rmSync(path, { recursive: true, force: true });
    await gitAsync(from, ["worktree", "prune"]);
  } catch {
    if (tries < 5) setTimeout(() => { void drop(from, path, tries + 1); }, 60_000 * (tries + 1)).unref();
  }
}

// ---- verifying ------------------------------------------------------------------------------------

export const VERIFY_BRIEF = [
  "# 验证修改项",
  "下面是你之前提的问题，编码 Agent 说已经改了。逐项读这一项的改动（必要时在工作区里看完整的代码；交了截图或报告的，需要时打开文件看），判断问题是不是真的解决了、有没有改出新问题，然后调用一次 `verify_tasks` 给每一项一个结论：",
  "- fixed：解决了；",
  "- not_fixed：没解决或只解决了一部分，note 写还差什么、该怎么改（交回编码 Agent 再改）；",
  "- regressed：这一项的改动本身带来了新问题，note 写清是什么和证据（会先回退这一项再重做）；",
  "- withdrawn：重新看过，问题本身不成立，note 写理由。",
  "编码 Agent 对问题有异议时，说明里会写它的理由：理由成立就 withdrawn，不成立就 not_fixed 并回应它的理由。",
  "只看这些修改项相关的改动；整份改动之后还有阶段评审，别的问题留给那时。",
].join("\n");
const SNAPSHOT_NOTE = "工作区是这些提交的快照（只读）；编码 Agent 同时在别处接着改别的项，你看到的是提交了的代码。";

/**
 * What a verification knows about the project's checks for its tasks: the host's last check when it
 * ran on their commits, else that none has yet. The coder's checks are in each task's notes.
 */
export async function verifyChecks(app: App, rootId: string, run: Run, worktrees: WorktreeRef[], tasks: CodeTask[]): Promise<string> {
  const multi = worktrees.length > 1;
  const lines = await seqFlatMap(worktrees, async (wt) => {
    const shas = tasks.flatMap((t) => t.commits[wt.space]?.slice(-1) ?? []);
    if (multi && !shas.length) return [];
    const head = multi ? `### ${wt.space}\n\n` : "";
    const dir = workDirOf(wt);
    const where = `编码工作区（依赖和构建产物在这里）：${dir}`;
    const command = await checkCommandOf(app, run, wt.space) ?? ((await listLessons(app, wt.space, { states: ["on"] })).some(l => l.pattern) ? "学到的约定" : undefined);
    if (!command) return [`${head}仓库没有设检查命令：只有编码 Agent 在说明里写的验证，宿主没有复核。\n${where}`];
    const last = await latestCheck(app, rootId, wt.space);
    const covers = !!last?.commit && shas.length > 0 && shas.every((s) => git(dir, ["merge-base", "--is-ancestor", s, last.commit!]).ok);
    if (!covers) return [`${head}这些项提交以后没有宿主检查记录。先看单项验证；待做清空时由评审负责人选仓库检查范围。\n${where}`];
    return [`${head}宿主的检查（${last!.command}）跑在提交 ${last!.commit!.slice(0, 8)}，包含这些项的提交：退出码 ${last!.code}\n${where}\n\n\`\`\`\n${last!.output.slice(-3000)}\n\`\`\``];
  });
  return `## 检查结果\n\n${lines.join("\n\n") || "（没有对应的提交）"}`;
}

/** A check verifies its tasks (verify_tasks); one it gives no verdict on is left to the stage review. */
export async function verifyGroup(app: App, o: { run: Run; check: string; tasks: CodeTask[]; runId: string; signal: AbortSignal; event: (type: string, data: unknown) => void; cwd?: string; snapshot?: boolean }) {
  const scope = await checkScope(app, o.run);
  const { rootId } = scope;
  const info = scope.infos.get(lookBase(o.check));
  if (!info || info.missing) {
    for (const t of o.tasks) await updateTask(app, rootId, t.seq, { state: "done" }, { by: "host", kind: "host", text: `评审项 ${o.check} 已经不在了，没有逐项验证，交给阶段评审` });
    return;
  }
  // What the coder handed in for each task (screenshots, reports): the files, for a check that reads images.
  const art = await import("../../../kernel/agent/run/artifacts.ts");
  const shots = (await art.listArtifacts(app, rootId)).filter((a) => a.task !== null);
  const parts = await seqMap(o.tasks, async (t) => {
    const said = t.notes.filter((n) => n.kind === "coder").at(-1)?.text;
    const mine = shots.filter((a) => a.task === t.seq);
    const diff = scope.worktrees.map((wt) => {
      const shas = t.commits[wt.space] ?? [];
      if (!shas.length) return "";
      const body = git(workDirOf(wt), ["diff", "--no-color", `${shas[0]}^`, shas.at(-1)!]).stdout;
      return body.trim() ? `${scope.multi ? `#### ${wt.space}\n\n` : ""}\`\`\`diff\n${truncate(body, 30000)}\n\`\`\`` : "";
    }).filter(Boolean).join("\n\n");
    return [await taskText(app, t), said ? `编码 Agent 的说明：${truncate(said, 2000)}` : "", mine.length ? `#### 这一项交的截图和报告\n\n${art.artifactsText(app, mine, { max: 12 })}` : "", diff ? `#### 这一项的改动\n\n${diff}` : "（这一项没有找到对应的提交，在工作区里看现在的代码）"].filter(Boolean).join("\n\n");
  });
  try {
    await runCheck(app, rootId, o.check, {
      run: o.run,
      task: `${VERIFY_BRIEF}${o.snapshot ? `\n${SNAPSHOT_NOTE}` : ""}\n\n${parts.join("\n\n")}\n\n${await verifyChecks(app, rootId, o.run, scope.worktrees, o.tasks)}`,
      cwd: o.cwd ?? scope.workspace.cwd,
      spaces: scope.spaces,
      indexed: scope.indexed,
      runId: o.runId,
      signal: o.signal,
      addTools: ["verify_tasks", "attach_artifact", "report_tests"],
      onEvent: (e) => o.event(e.type, { ...e, phase: "reviewer", check: o.check, verify: true }),
    });
  } catch (e) {
    if (o.signal.aborted) throw e;
    o.event("status", { text: `${scope.label(o.check)}没能完成验证：${(e as Error).message}` });
  }
  for (const t of o.tasks) if ((await getTask(app, rootId, t.seq)).state === "verify") await updateTask(app, rootId, t.seq, { state: "done" }, { by: "host", kind: "host", text: `${scope.label(o.check)}没有给出验证结论，交给阶段评审` });
}

/** A round coding now, in this process: what its checks verify meanwhile and what comes back to it. */
type OpenRound = {
  rootId: string;
  event: (type: string, data: unknown) => void;
  signal: AbortSignal;
  /** Tasks not fixed come back to this round (the coder is still at it, or gets one more turn). */
  accepting: boolean;
  /** Per check: the verification running or waiting; `waiting` checks collect their tasks when they start. */
  chains: Map<string, Promise<void>>;
  waiting: Set<string>;
  running: Set<Promise<void>>;
  /** Tasks brought back to this round, with where the branches were then. */
  back: Map<number, Record<string, string>>;
  snaps: number;
};
const open = new Map<string, OpenRound>();

const headsNow = async (app: App, rootId: string) => Object.fromEntries((await worktreesOf(app, rootId)).map((w) => [w.space, git(workDirOf(w), ["rev-parse", "HEAD"]).stdout.trim()]));

/** code.ts, before the coder's first turn of a task-driven round. */
export async function openRound(app: App, runId: string, ctx: { event: (type: string, data: unknown) => void; signal: AbortSignal }) {
  open.set(runId, { rootId: await workRootOf(app, runId), ...ctx, accepting: true, chains: new Map(), waiting: new Set(), running: new Set(), back: new Map(), snaps: 0 });
}

/**
 * finish_task (or a first objection) by the round's own coder: when none of the tasks this round has
 * from the same check is still being coded, that check verifies them now. True when it started.
 */
export async function taskFinished(app: App, roundRunId: string, seq: number): Promise<boolean> {
  const r = open.get(roundRunId);
  if (!r || !r.accepting) return false;
  const t = await getTask(app, r.rootId, seq);
  if (t.state !== "verify" || !t.verifier) return false;
  if ((await listTasks(app, r.rootId)).some((x) => x.coderRun === roundRunId && x.verifier === t.verifier && x.state === "coding")) return false;
  verifyNow(app, roundRunId, r, t.verifier);
  return true;
}

function verifyNow(app: App, runId: string, r: OpenRound, check: string) {
  if (r.waiting.has(check)) return;
  r.waiting.add(check);
  const step = (r.chains.get(check) ?? Promise.resolve()).then(async () => dbAfter(async () => {
    r.waiting.delete(check);
    const tasks = (await listTasks(app, r.rootId)).filter((x) => x.coderRun === runId && x.verifier === check && x.state === "verify");
    if (!tasks.length || r.signal.aborted) return;
    const snap = await snapshot(await worktreesOf(app, r.rootId), join(app.runsDir, runId, "snap", `v${++r.snaps}`));
    try {
      r.event("status", { text: `${checkLabel(new Map(reviewChecks(app).map((c) => [c.name, c])), check)}验证 ${tasks.map((t) => taskLabel(t.seq)).join("、")}（编码 Agent 接着做别的项）` });
      await verifyGroup(app, { run: await getRun(app, runId), check, tasks, runId, signal: r.signal, event: r.event, cwd: snap.cwd, snapshot: true });
    } finally {
      await snap.release();
    }
    await afterVerify(app, runId, r, tasks);
  })).catch((e) => {
    if (!r.signal.aborted) r.event("status", { text: `${check} 的验证没有完成：${(e as Error).message}` });
  });
  r.chains.set(check, step);
  r.running.add(step);
  void step.finally(() => r.running.delete(step));
}

/** What the coder hears about tasks a check just verified; not fixed ones come back to this round when it still takes them. */
async function afterVerify(app: App, runId: string, r: OpenRound, tasks: CodeTask[]) {
  const reverting = new Set(((await workState(app, r.rootId)).reverts ?? []).map((x) => x.seq));
  for (const before of tasks) {
    const t = await getTask(app, r.rootId, before.seq);
    const said = t.notes.filter((n) => n.kind === "verify").at(-1)?.text ?? "";
    const head = `${taskLabel(t.seq)}「${truncate(t.title, 60)}」${said ? `：${truncate(said, 1500)}` : ""}`;
    if (t.state === "todo" && reverting.has(t.seq)) addRoundFeedback(runId, `- ${head}\n  下一轮开始时先回退这一项再重做，这一轮不要再改它。`);
    else if (t.state === "todo" && r.accepting) {
      await bringBack(app, runId, r, t.seq, "验证没过，交回这一轮接着改");
      addRoundFeedback(runId, `- ${head}\n  在这一轮接着改，改完照常提交、finish_task。`);
    } else if (t.state === "assistant" || t.state === "owner") addRoundFeedback(runId, `- ${head}\n  试了几次还没改好，交给了${t.state === "assistant" ? "发起交办的助手" : "本人"}，这一轮跳过它。`);
  }
}

async function bringBack(app: App, runId: string, r: OpenRound, seq: number, text: string) {
  r.back.set(seq, await headsNow(app, r.rootId));
  await updateTask(app, r.rootId, seq, { state: "coding", coderRun: runId }, { by: "host", kind: "host", text });
}

/**
 * The coder's turn ended. With `more` (one more turn may follow): its finished tasks not verified yet
 * are verified now and what is not fixed comes back; without: only the verifications running are
 * waited for, and what they send back waits for the next round. Returns what the next turn is told
 * when the round still has tasks to code: ones that came back (not fixed, or new from a second look)
 * and ones it has not got to yet (a coder often stops after one or two of them).
 */
export async function settleTurn(app: App, runId: string, more: boolean): Promise<string | null> {
  const r = open.get(runId);
  if (!r) return null;
  r.accepting = more;
  if (more) {
    const checks = new Set((await listTasks(app, r.rootId)).filter((x) => x.coderRun === runId && x.state === "verify" && x.verifier).map((x) => x.verifier!));
    for (const c of checks) verifyNow(app, runId, r, c);
  }
  while (r.running.size) await Promise.allSettled([...r.running]);
  const said = takeRoundFeedback(runId);
  const left = (await listTasks(app, r.rootId)).filter((t) => t.state === "coding" && t.coderRun === runId);
  if (!more || !left.length) return null;
  const back = left.filter((t) => r.back.has(t.seq));
  const untouched = left.filter((t) => !r.back.has(t.seq));
  return [
    said ?? "",
    back.length ? `## 还在你这一轮的项\n\n逐项改、提交、finish_task；拿不准的照常 ask_reviewer 或 report_task。\n\n${(await seqMap(back, (t) => taskText(app, t))).join("\n\n")}` : "",
    untouched.length ? `## 这一轮还没做的项\n\n这些也是这一轮的，你停下时还没做。接着逐项做：改、验证、提交、finish_task；做不了的用 report_task 说明原因，不要留给下一轮。\n\n${(await seqMap(untouched, (t) => taskText(app, t))).join("\n\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

/**
 * The round's coding is over (code.ts, before settling its tasks): nothing comes back to it any more.
 * A task brought back and not committed again since waits for the next round.
 */
export async function closeRound(app: App, runId: string) {
  const r = open.get(runId);
  if (!r) return;
  r.accepting = false;
  while (r.running.size) await Promise.allSettled([...r.running]);
  open.delete(runId);
  takeRoundFeedback(runId);
  const worktrees = await worktreesOf(app, r.rootId);
  for (const [seq, heads] of r.back) {
    const t = await getTask(app, r.rootId, seq);
    if (t.state !== "coding" || t.coderRun !== runId) continue;
    const named = new RegExp(`^Omem-Task:.*\\b${taskLabel(seq)}\\b`, "m");
    const again = worktrees.some((w) => heads[w.space] && named.test(git(workDirOf(w), ["log", "--format=%B", `${heads[w.space]}..HEAD`]).stdout));
    if (!again) await updateTask(app, r.rootId, seq, { state: "todo" }, { by: "host", kind: "host", text: "这一轮没来得及再改，下一轮接着改" });
  }
}

// ---- a second look by another model -----------------------------------------------------------------

const looking = new Map<string, Promise<void>>();

/** The model a second look of `check` uses in this work: chosen once from review.rotation, not the first look's. */
async function lookAI(app: App, rootId: string, check: string, first: { profile: string | null; model: string | null }) {
  const w = await workState(app, rootId);
  const had = w.lookAI?.[check];
  if (had && await reviewPickAllowed(app, had)) return had;
  const list = await seqFilter(app.config.review.rotation ?? [], async (x) => await reviewPickAllowed(app, x) && !(x.profile === first.profile && (x.model ?? null) === (first.model ?? null)));
  if (!list.length) return null;
  const taken = Object.values(w.lookAI ?? {});
  const pick = list.find((x) => !taken.some((t) => t.profile === x.profile && t.model === x.model)) ?? list[taken.length % list.length];
  const ai = { profile: pick.profile, ...(pick.model ? { model: pick.model } : {}), ...(pick.effort ? { effort: pick.effort } : {}) };
  await setWorkState(app, rootId, { lookAI: { ...(w.lookAI ?? {}), [check]: ai } });
  return ai;
}

/**
 * After a stage review: the checks review-lead (or the owner, “每轮换模型”) wants looked at again by
 * another model, recorded on the work for startLook. The owner's “不换模型” and an empty
 * review.rotation turn it off.
 */
export async function planLook(app: App, rootId: string, run: Run, plan: ReviewPlan, stage: number, since: Record<string, string> | undefined): Promise<LookState | null> {
  const rotate = (run.input as { roundReview?: RoundReview }).roundReview?.rotate;
  if (rotate === false || !(app.config.review.rotation ?? []).length) return null;
  const chosen = rotate === true
    ? plan.checks.map((name) => ({ name, focus: plan.second?.find((c) => c.name === name)?.focus ?? plan.focus?.[name] ?? "" }))
    : plan.second ?? [];
  const round = Number((run.input as { round?: number }).round ?? 1);
  const checks = await seqFilter(chosen, async (c) => {
    const row = await reviewFor(app, run.id, round, c.name);
    return row && row.verdict !== "failed" && !!await lookAI(app, rootId, c.name, { profile: row.profile_id, model: row.model });
  });
  if (!checks.length) return null;
  const worktrees = await worktreesOf(app, rootId);
  // Without `since` the look reads the whole change, as the first stage review did.
  const look: LookState = { run: run.id, round, stage, ...(since ? { since } : {}), heads: await headsAt(app, rootId, worktrees, stage), checks };
  await setWorkState(app, rootId, { look });
  return look;
}

/** The second look recorded on the work, started unless it runs already; null when there is none. `done` is for whoever waits for its end. */
export async function startLook(app: App, rootId: string): Promise<{ done: Promise<void> } | null> {
  if (!moduleEnabled("coding")) return null;
  const running = looking.get(rootId);
  if (running) return { done: running };
  const look = (await workState(app, rootId)).look;
  if (!look) return null;
  const begun = looking.get(rootId);
  if (begun) return { done: begun };
  const p = dbTurn(() => runLook(app, rootId, look)).catch((e) => console.warn(`[omem] 复看没有完成：${(e as Error).message}`)).finally(() => looking.delete(rootId));
  looking.set(rootId, p);
  return { done: p };
}
export const lookRunning = (rootId: string) => looking.get(rootId) ?? null;

export async function resumeLook(ctx: RunContext) {
  if (!moduleEnabled("coding")) throw new HttpError(404, "模块 coding 已关闭");
  const rootId = String(ctx.run.input.workId);
  await (await startLook(ctx.app, rootId))?.done;
  const r = await getRun(ctx.app, ctx.run.id);
  if (r.status === "failed") throw new Error(r.error!);
  return r.output;
}

function lookBrief(label: string, ai: string, first: { title: string; severity: string; file_path: string | null }[], focus: string) {
  return [
    "## 这次是复看",
    `${label}评审已经看过这一段改动${first.length ? "，提了下面这些问题（已经交给编码 Agent 在改）" : "，没有提问题"}。你用另一个模型（${ai}）重新看同一段改动：不要重复这些问题，找它没发现的；第一次的结论你认为不对的也可以指出。工作区是这段改动的快照（只读），编码 Agent 同时在别处改第一次的问题。`,
    first.map((f) => `- [${f.severity}] ${f.file_path ? `${f.file_path} ` : ""}${f.title}`).join("\n"),
    focus.trim() ? `## 这次请重点看\n\n${focus.trim()}` : "",
  ].filter(Boolean).join("\n\n");
}

/** One second look: the checks on their models, review-lead's ruling, new tasks to the round coding now. */
async function runLook(app: App, rootId: string, look: LookState) {
  const reviewed = await getRun(app, look.run);
  const plan = reviewed.output.reviewPlan as ReviewPlan;
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const ais = (await workState(app, rootId)).lookAI ?? {};
  const names = look.checks.map((c) => lookName(c.name));
  const title = `复看：${look.checks.map((c) => `${checkLabel(infos, c.name)}（${aiText(ais[c.name])}）`).join("、")}`;
  const saved = (await all<{ id: string; input: string }>(app.db, "select id,input from runs where parent_id = ? and status in ('queued','running') order by created_at desc limit 100", reviewed.id))
    .find(r => json<{ secondLookOf?: string }>(r.input, {}).secondLookOf === reviewed.id);
  const child = saved ? await getRun(app, saved.id) : await createRun(app, {
    kind: "agent",
    spaceId: reviewed.spaceId,
    title: truncate(title, 80),
    input: { role: "reviewer", secondLookOf: reviewed.id, workId: rootId, checks: names, task: title },
    parentId: reviewed.id,
    userId: await runUser(app, reviewed.id),
    taken: true,
  });
  if (saved) await sql(app.db, "update runs set status = 'running', started_at = ? where id = ? and status = 'queued'", now(), child.id);
  await app.emit({ type: "run", runId: child.id, status: "running" });
  const controller = new AbortController();
  const untrack = trackAbort(child.id, controller);
  const event = (type: string, data: unknown) => addRunEvent(app, child.id, type, data);
  const tell = async (text: string) => addRunEvent(app, (await lastRound(app, rootId)).id, "status", { text });
  await tell(`${title}，和修改同时进行`);
  let snap: Awaited<ReturnType<typeof snapshot>> | null = null;
  try {
    snap = await snapshot(await worktreesOf(app, rootId), join(app.runsDir, child.id, "snap"), look.heads, !!saved);
    await setRunOutput(app, reviewed.id, { lookReviewHeads: look.heads, reviewPlan: { ...plan, looks: [...new Set([...(plan.looks ?? []), ...names])] } });
    const ctx = await reviewContext(app, reviewed.id, undefined, { since: look.since, to: look.heads, dirs: snap.dirs, cwd: snap.cwd });
    const round = look.round;
    const outcomes = await Promise.allSettled(look.checks.map(async (c) => dbTurn(async () => {
      const name = lookName(c.name);
      // Already looked (the server restarted after it submitted): its findings may be tasks by now.
      if (await reviewFor(app, reviewed.id, round, name)) return;
      const first = (await roundFindings(app, reviewed.id, round)).filter((f) => f.check_name === c.name);
      const res = await runCheck(app, rootId, name, {
        run: reviewed,
        task: [ctx.reviewTask, checkBrief(infos.get(c.name)!, plan), lookBrief(checkLabel(infos, c.name), aiText(ais[c.name]), first, c.focus), taskCheckBrief(await taskList(app, rootId))].join("\n\n"),
        cwd: snap!.cwd,
        spaces: ctx.spaces,
        indexed: ctx.indexed,
        runId: child.id,
        signal: controller.signal,
        onEvent: (e) => dbLater(() => event(e.type, { ...e, phase: "reviewer", check: name })),
      });
      if (!await reviewFor(app, reviewed.id, round, name)) {
        const text = replyOf(res).trim();
        await recordReview(app, { codeRunId: reviewed.id, round, check: name, verdict: /结论[：:]\s*通过/.test(text) ? "approved" : "changes_requested", summary: truncate(text, 4000), findings: [], ai: res.ai });
      }
    })));
    await flushRunText(app, child.id);
    const failed = outcomes.flatMap((o, i) => (o.status === "rejected" ? [`${checkLabel(infos, names[i])}：${(o.reason as Error).message}`] : []));
    if (failed.length === outcomes.length) throw new Error(failed.join("；"));
    const fresh = (await roundFindings(app, reviewed.id, round)).filter((f) => names.includes(f.check_name) && f.state === "open" && !(f as { task_id?: number | null }).task_id);
    const made: CodeTask[] = [];
    if (fresh.length && !controller.signal.aborted) {
      const lead = await stageResult({ app, run: child, signal: controller.signal, event: (a, b) => dbLater(() => event(a, b)) }, "look/ruling", "复看负责人汇总", () => lookRuling(app, rootId, reviewed, round, fresh, ctx.reviewTask, child.id, controller.signal, (a, b) => dbLater(() => event(a, b))));
      const ids = new Set(fresh.map((f) => f.id));
      // Without a ruling only what is still open (never ruled on) becomes a task.
      const ruled = (await roundFindings(app, reviewed.id, round)).filter((x) => ids.has(x.id) && (lead.by === "lead" || x.state === "open"));
      made.push(...(await tasksFromRuling(app, rootId, ruled, lead)).filter((t) => !isLater(t)));
    }
    const joined = await joinRound(app, rootId, await seqFilter(made, async (t) => (await getTask(app, rootId, t.seq)).state === "todo"));
    const w = await workState(app, rootId);
    const stages = [...(w.stages ?? [])];
    if (stages.length) stages[stages.length - 1] += made.length;
    await setWorkState(app, rootId, { look: null, stages });
    const summary = made.length ? `新增 ${made.map((t) => `${taskLabel(t.seq)} ${t.title}`).join("；")}${joined ? "（已交给正在编码的这一轮）" : ""}` : "没有发现新的问题";
    await setRunOutput(app, child.id, { answer: `${summary}${failed.length ? `\n\n没完成：${failed.join("；")}` : ""}`, looks: names });
    await sql(app.db, "update runs set status = 'done', finished_at = ? where id = ?", now(), child.id);
    await app.emit({ type: "run", runId: child.id, status: "done" });
    await tell(`复看完成：${summary}`);
  } catch (e) {
    if (isStopping()) return;
    await flushRunText(app, child.id);
    const cancelled = controller.signal.aborted;
    // Not tried again by itself: the next stage review may ask for another.
    await setWorkState(app, rootId, { look: null });
    await sql(app.db, "update runs set status = ?, error = ?, finished_at = ? where id = ?", cancelled ? "cancelled" : "failed", (e as Error).message, now(), child.id);
    await addRunEvent(app, child.id, "error", { message: (e as Error).message });
    await app.emit({ type: "run", runId: child.id, status: cancelled ? "cancelled" : "failed" });
    await tell(`复看没有完成：${truncate((e as Error).message, 300)}`);
  } finally {
    if (!isStopping()) await snap?.release();
    untrack();
  }
}

const LOOK_RULING = [
  "# 裁决复看的问题",
  "另一个模型复看了这一段改动，提了下面这些问题。第一次评审的问题已经是修改项（列在下面），和它们重复的按下面的规则并进去。逐条用 `rule_review` 裁决。",
].join("\n");

/** review-lead on what a second look found, next to the tasks the work has. */
async function lookRuling(app: App, rootId: string, reviewed: Run, round: number, fresh: Awaited<ReturnType<typeof roundFindings>>, reviewTask: string, runId: string, signal: AbortSignal, event: (type: string, data: unknown) => void): Promise<LeadResult> {
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const fmt = (f: (typeof fresh)[number]) => `- #${f.id} [${checkLabel(infos, f.check_name)} · ${SEVERITY_LABEL[f.severity]}${breaksText(f)}] ${f.file_path ? `${f.file_path}${f.line ? `:${f.line}` : ""} ` : ""}${f.title}${f.detail ? `\n  ${truncate(f.detail, 600)}` : ""}${f.suggestion ? `\n  建议：${truncate(f.suggestion, 400)}` : ""}`;
  const host: LeadResult = { round, verdict: "revise", summary: "", changeRequest: "", rerun: [], by: "host" };
  const models = (await seqMap([...new Set(fresh.map((f) => f.check_name))], async (name) => {
    const row = await reviewFor(app, reviewed.id, round, name);
    return `- ${checkLabel(infos, name)}：${[row?.profile_id, row?.model, row?.effort].filter(Boolean).join(" · ") || "模型未记录"}${row?.independence === "same" ? "（和编码同一家模型）" : ""}`;
  })).join("\n");
  await setRunOutput(app, reviewed.id, { reviewLeadDraft: null });
  try {
    const scope = await checkScope(app, reviewed);
    await runRole(app, {
      role: "review-lead",
      reviewLead: true,
      addTools: ["propose_repo_lesson"],
      spaceId: reviewed.spaceId!,
      spaces: scope.spaces,
      ...scope.workspace,
      task: [LOOK_RULING, `## 复看所用模型\n\n${models}`, await independenceWarnings(app, reviewed.id, round), `## 已有的修改项\n\n${await taskList(app, rootId) || "（没有）"}`, await thirdFixText(app, rootId), `## 复看提的问题\n\n${fresh.map(fmt).join("\n")}`, TASK_RULING, await repoLessonsForTask(app, reviewed, { repos: async () => (await worktreesOf(app, rootId)).map(w => w.space), root: rootId, findings: fresh }), reviewTask].filter(Boolean).join("\n\n"),
      runId,
      signal,
      onEvent: (e) => event(e.type, { ...e, phase: "lead" }),
      profileId: app.config.agents.roles["review-lead"],
      execution: namedReviewAI(reviewed.input as Parameters<typeof namedReviewAI>[0], "review-lead"),
    });
  } catch (e) {
    if (signal.aborted) throw e;
    event("status", { text: `评审负责人没有裁决复看的问题（${(e as Error).message}），都作为修改项` });
    return host;
  }
  const draft = (await getRun(app, reviewed.id)).output.reviewLeadDraft as (Omit<LeadResult, "by"> | null | undefined);
  return draft && draft.round === round ? { ...draft, by: "lead" } : host;
}

/** New tasks join the round coding now (the coder hears at its next omem tool call); false when none is. */
export async function joinRound(app: App, rootId: string, tasks: CodeTask[], source?: string): Promise<boolean> {
  if (!tasks.length) return false;
  const last = await lastRound(app, rootId);
  const r = open.get(last.id);
  if (!r || !r.accepting) return false;
  for (const t of tasks) await bringBack(app, last.id, r, t.seq, `${source ?? "复看新发现"}，交给正在编码的这一轮`);
  addRoundFeedback(last.id, `- ${source ?? "复看（另一个模型）新发现"}：${tasks.map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 60)}」`).join("、")}，已经加给你这一轮，和别的项一样逐项改、提交、finish_task。`);
  return true;
}
