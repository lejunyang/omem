import type { App } from "../../../core/app.ts";
import { withinTx } from "../../../core/db.ts";
import { git } from "../../../core/git.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { createRun, addRunEvent, getRun, runUser, setRunOutput, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { isPushing } from "../branch/code-branch.ts";
import { leasedTo, sameWorktree, workDirOf, guardResumedTree } from "../branch/workspaces.ts";
import { rounds } from "../branch/worktrees.ts";
import { reviewBusy } from "../review/required.ts";
import { worktreesOf } from "../run/worktrees.ts";
import { requireSandboxHere } from "../run/checks.ts";
import { withEnvironmentWait, waitingForEnvironment } from "../environment/wait.ts";
import { prepareRepositories } from "../environment/prepare.ts";
import { environmentTarget } from "../environment/access.ts";
import { checkCommandOf, type CheckEvidence } from "./code-check-state.ts";
import { runStageChecks } from "./code-check-plan.ts";
import { activeRecheck } from "./recheck-guard.ts";

type Target = Awaited<ReturnType<typeof environmentTarget>>;
type Checks = { space: string; head: string; branch: string; digest: string }[];

/** A detached checkout and its work branch must still denote the same committed tree. */
async function snapshot(app: App, target: Target, selected?: string[]): Promise<Checks> {
  const { first, latest } = target;
  if (first.input.branches || !first.input.taskMode || first.output.checkoutPending || first.output.activeBranchSync)
    throw new HttpError(409, "只能重查已检出工作分支的修改项交办。");
  if (latest.status !== "done" || !Array.isArray(latest.output.repos) || isPushing(first.id) ||
      (await rounds(app, first.id)).some(r => ["queued", "running"].includes(r.status)) || await reviewBusy(app, latest))
    throw new HttpError(409, "交办还没有完成本轮编码，或正在评审、推送。");
  const trees = await worktreesOf(app, first.id);
  const expected = (first.input.repos as string[] | undefined) ?? [first.spaceId];
  if (!trees.length || trees.length !== expected.length || expected.some(id => !trees.some(w => w.space === id)))
    throw new HttpError(409, "本轮仓库与原交办不符。");
  const out: Checks = [];
  for (const tree of trees) {
    if (selected && !selected.includes(tree.space)) continue;
    const cmd = await checkCommandOf(app, latest, tree.space);
    if (!cmd) continue;
    const root = (await findSpace(app, tree.space))?.rootPath;
    const dir = workDirOf(tree);
    const common = (path: string) => git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.trim();
    const actual = common(dir);
    if (!tree.commits || tree.pending || !root || !actual || !sameWorktree(actual, common(root)) ||
        !sameWorktree(dir, git(dir, ["rev-parse", "--show-toplevel"]).stdout.trim()) ||
        (tree.slot && (!sameWorktree(tree.slot, dir) || leasedTo(app, dir) !== first.id)))
      throw new HttpError(409, `${tree.space} 已没有可重查的原工作区，请先继续交办。`);
    await guardResumedTree(app, root, latest.id, tree);
    const ref = git(root, ["rev-parse", "--verify", `refs/heads/${tree.branch}`]);
    const head = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
    const status = git(dir, ["status", "--porcelain"]);
    if (!ref.ok || !head || head !== ref.stdout.trim() || !status.ok || status.stdout.trim())
      throw new HttpError(409, `${tree.space} 的工作区与分支提交不一致，或有未提交的改动。`);
    out.push({ space: tree.space, head, branch: tree.branch, digest: sha256(cmd) });
  }
  if (!out.length || selected?.some(id => !out.some(r => r.space === id)))
    throw new HttpError(400, "请选择本次交办中已配置检查命令的仓库。");
  return out;
}

export async function queueRecheck(app: App, id: string, actor: string, opts: { spaces?: string[]; repair?: boolean } = {}) {
  const target = await environmentTarget(app, id, actor);
  const { first, latest, person } = target;
  const checks = await snapshot(app, target, opts.spaces);
  return withinTx(app.db, async () => {
    if (isPushing(first.id)) throw new HttpError(409, "交办正在推送。");
    if (await activeRecheck(app, first.id)) throw new HttpError(409, "这次交办已有检查在排队或执行。");
    const task = await createRun(app, {
      kind: "coding-check", spaceId: latest.spaceId, parentId: first.id, userId: person, lane: `coding-check:${first.id}`,
      title: opts.repair ? "重新准备环境并检查当前提交" : "重新检查当前提交",
      input: { codeRunId: latest.id, requestedBy: actor, checks, repair: !!opts.repair,
        spaces: [...new Set([...(latest.spaceId ? [latest.spaceId] : []), ...checks.map(c => c.space)])] },
    });
    await audit(app, actor, "code.recheck", latest.id, { runId: task.id, checks, repair: !!opts.repair });
    return task;
  });
}

/** The check run owns cancellation and progress. Only the real repository runner writes evidence. */
export async function runRecheck(ctx: RunContext) {
  return withEnvironmentWait(ctx, () => checkNow(ctx));
}

async function checkNow(ctx: RunContext) {
  const { app, run, signal } = ctx;
  const { codeRunId, requestedBy, checks } = run.input as { codeRunId: string; requestedBy: string; checks: Checks };
  const spaces = checks.map(item => item.space);
  const validate = async () => {
    signal.throwIfAborted();
    const target = await environmentTarget(app, codeRunId, requestedBy);
    if (target.latest.id !== codeRunId || target.first.id !== run.parentId || await runUser(app, run.id) !== target.person ||
        await activeRecheck(app, target.first.id) !== run.id || JSON.stringify(await snapshot(app, target, spaces)) !== JSON.stringify(checks))
      throw new HttpError(409, "排队后交办、提交或检查命令已变化，请重新检查。");
    return target;
  };
  const { latest } = await validate();
  await requireSandboxHere(app, latest.id);
  // Cancellation, a failed setup or a changed worktree must not expose an older pass again.
  const previous = (latest.output.repositoryCheckEvidence ?? []) as CheckEvidence[];
  const pending: CheckEvidence[] = [];
  for (const { space, head, digest } of checks) {
    const full = await checkCommandOf(app, latest, space);
    if (!full || sha256(full) !== digest) throw new HttpError(409, "检查命令已变化，请重新检查。");
    pending.push({ space, full, head, mode: "full", passed: false, checks: [], reason: "重新检查当前提交", summary: "重新检查尚未完成" });
  }
  await setRunOutput(app, latest.id, { repositoryCheckEvidence: [
    ...pending, ...previous.filter(p => !pending.some(c => p.space === c.space && p.full === c.full && p.head === c.head)),
  ] });
  const trees = await worktreesOf(app, run.parentId!);
  await prepareRepositories({ ...ctx, job: run, run: latest, worktrees: trees.filter(w => spaces.includes(w.space)),
    phase: "recheck", checkOnly: true, force: !!run.input.repair || waitingForEnvironment(run)?.repair });
  await validate();
  await addRunEvent(app, latest.id, "status", { text: "开始重新检查当前提交，不改代码、不推送。", checkRunId: run.id });
  const writes: Promise<unknown>[] = [];
  const event = (type: string, data: unknown) => {
    writes.push(addRunEvent(app, latest.id, type, data));
    if (type === "check") ctx.event("status", { text: `仓库检查退出码 ${(data as { code: number }).code}` });
  };
  let passed: boolean;
  try {
    passed = await runStageChecks(app, latest, [], signal, event, { force: true, spaces, pause: "recheck", validate: async () => { await validate(); } });
  } finally { await Promise.all(writes); }
  const evidence = (await getRun(app, latest.id)).output.repositoryCheckEvidence as CheckEvidence[];
  const results = checks.map(c => {
    const row = evidence.find(e => e.space === c.space && e.head === c.head && sha256(e.full) === c.digest);
    return { space: c.space, head: c.head, passed: !!row?.passed };
  });
  const ok = passed && results.every(r => r.passed);
  await addRunEvent(app, latest.id, "status", { text: ok ? "当前提交全量检查通过。" : "重新检查未通过，见检查输出。", checkRunId: run.id });
  await audit(app, requestedBy, "code.recheck.result", latest.id, { runId: run.id, results });
  return { passed: ok, results };
}
