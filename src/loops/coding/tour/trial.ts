import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { git, gitAsync } from "../../../core/git.ts";
import { getSpace } from "../../../core/spaces.ts";
import { HttpError, json, truncate } from "../../../core/util.ts";
import { createRun, getRun, type Run, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { leavesTree, releaseWorkspace } from "../branch/workspaces.ts";
import type { WorktreeRef } from "../branch/worktree-index.ts";
import { checkOfTests, documentation, isTest, packageScripts } from "../checks/code-check-plan.ts";
import { checkCommandOf } from "../checks/code-check-state.ts";
import { environmentTarget } from "../environment/access.ts";
import { prepareHelper } from "../environment/prepare.ts";
import { repositoryCommand, requireSandboxHere, type Check } from "../run/checks.ts";
import { addWorktree, worktreesOf } from "../run/worktrees.ts";
import { gitDirOf, WORKTREE } from "../tasks/code-tasks.ts";
import { fileChanges, rangeText, type FileChange, type Range } from "./changes.ts";
import { keyOf, type Piece, type Place } from "./notes.ts";
import { savedTour, type Saved } from "./store.ts";
import { actOf, without, type Act } from "./without.ts";

/**
 * “删掉会怎样” put to the test (docs/v2/loops/coding/code-tour.md §9): the piece of code is taken back in a workspace
 * of the run's own and the repository's check command runs there, the same one and under the same isolation
 * (run/checks.ts) as after a round. When it fails, it runs once more with the code as it was: a check that
 * fails either way says nothing about the piece. The work's own branch and workspace are not touched.
 */
export type Scope = "tests" | "full";
type Input = { codeRunId: string; space: string; requestedBy: string; place: Place; range: Range; act: Act; scope: Scope; command: string; from: string; to: string };
type Ran = { code: number; output: string; ms: number };
/** `broken`: the check fails with the code as it was too. */
type Outcome = "passes" | "fails" | "broken";
export type Trial = { id: string; key: string; at: string; scope: Scope; command: string; state: "waiting" | Outcome | "failed"; text: string; output: string | null; old: boolean };

const DONE: Record<Act, string> = { remove: "删掉这段", restore: "把这段删掉的代码放回去", undo: "把这段改回原样" };
const CHECK: Record<Scope, string> = { tests: "这次改动带的测试", full: "仓库检查" };
const fileOf = (files: FileChange[], r: Range) => files.find((f) => f.space === r.space && f.path === r.file);
/** What can be tried with a piece; null for tests and documents, which no check would miss. */
export function trialOf(files: FileChange[], r: Range): Act | null {
  const f = fileOf(files, r);
  return !f || documentation(f.path) || isTest(f.path) ? null : actOf(f, r);
}
/** Words that ask what happens without the code. */
export const asksWithout = (text: string) => /(删|去|拿|移除|省)(掉|了|去)|移除|不要(这|它)|没有(这|它)|without|remov/i.test(text);

/** Queue a trial of a piece; asked again while the same one waits, that one is returned. */
export async function requestTrial(app: App, o: { root: Run; last: Run; saved: Saved; piece: Piece; full?: boolean; userId: string }) {
  const { root, last, saved, piece } = o, { person } = await environmentTarget(app, last.id, o.userId);
  const files = fileChanges(saved.patches), space = piece.seg.space, act = trialOf(files, piece.seg);
  if (!act) throw new HttpError(409, "这段是测试、文档或没有文字的文件，没什么可试的");
  const repo = saved.tour.repos.find((r) => r.space === space), wt = (await worktreesOf(app, root.id)).find((w) => w.space === space), dir = wt && await gitDirOf(app, wt);
  if (!repo || repo.to === WORKTREE || !dir) throw new HttpError(409, "这次的代码没有提交，取不出一份来试");
  const full = await checkCommandOf(app, last, space);
  if (!full) throw new HttpError(409, "这个仓库没有设检查命令，没有可以跑的。在仓库空间里设好再试");
  // The tests the change came with know it best: those of the same step, else all of them.
  const tests = (list: Range[]) => [...new Set(list.filter((r) => r.space === space && isTest(r.file) && fileOf(files, r)?.status !== "deleted").map((r) => r.file))];
  const near = tests(saved.tour.steps.find((s) => s.id === piece.step)?.segments ?? []);
  const scripts = packageScripts(dir, repo.to), narrow = o.full ? null : checkOfTests(full, scripts, near) ?? checkOfTests(full, scripts, tests(files.map((f) => ({ space: f.space, file: f.path }))));
  const { file, start, end, side } = piece.seg;
  const input: Input = { codeRunId: last.id, space, requestedBy: o.userId, place: piece.place, range: { space, file, start, end, side }, act, scope: narrow ? "tests" : "full", command: narrow ?? full, from: repo.from, to: repo.to };
  const going = (await rowsOf(app, root.id)).find((r) => ["queued", "running"].includes(r.status) && keyOf(r.input.place) === piece.key && r.input.command === input.command);
  if (going) return getRun(app, going.id);
  return createRun(app, {
    kind: "coding-trial", spaceId: last.spaceId, parentId: root.id, userId: person, lane: `coding-trial:${root.id}`,
    title: truncate(`试着${DONE[act]}：${rangeText(input.range, false)}`, 80), input: { ...input, spaces: [...new Set([...(last.spaceId ? [last.spaceId] : []), space])] },
  });
}

/** A workspace of the run's own holding the change the way a branch under review does: HEAD where it starts, the change staged. */
async function takeTree(ctx: RunContext, t: Input): Promise<WorktreeRef> {
  const { app, run } = ctx, repo = await getSpace(app, t.space), path = join(app.runsDir, run.id, "work", t.space);
  await giveBack(app, run.id, t.space, path);
  mkdirSync(dirname(path), { recursive: true });
  const slot = (await addWorktree(app, repo, run.id, path, t.to, (text) => ctx.event("status", { text })))?.path;
  const tree: WorktreeRef = { space: t.space, path, branch: "", base: t.from, tip: t.to, ...(slot ? { slot } : {}) };
  const r = git(path, ["reset", "-q", "--soft", t.from]);
  if (r.ok) return tree;
  await giveBack(app, run.id, t.space, path);
  throw new Error(`没能取出这一版代码：${truncate(r.stderr.trim(), 300)}`);
}
/** Also what a trial the service was stopped in left behind. */
async function giveBack(app: App, runId: string, space: string, path: string) {
  const link = lstatSync(path, { throwIfNoEntry: false });
  if (!link) return;
  if (link.isSymbolicLink()) { releaseWorkspace(runId, { path, slot: existsSync(path) ? realpathSync(path) : path }); return; }
  const root = (await getSpace(app, space)).rootPath!;
  await gitAsync(root, ["worktree", "remove", "--force", path]);
  rmSync(path, { recursive: true, force: true });
  await gitAsync(root, ["worktree", "prune"]);
}

/** Take the piece back in the tree; the way to put it there again. */
function takeBack(dir: string, f: FileChange, r: Range): () => void {
  const path = join(dir, f.path), there = existsSync(path);
  let folder = dirname(path);
  while (!existsSync(folder)) folder = dirname(folder);
  // A link in the change may lead out of the workspace.
  if (leavesTree(dir, folder) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("这个文件是链接，没有试");
  const was = there ? readFileSync(path) : null, text = was?.toString("utf8") ?? null;
  if (was && !Buffer.from(text!, "utf8").equals(was)) throw new Error("这个文件不是 UTF-8 文字，没有试");
  const next = without(f, r, text);
  if (next === null) rmSync(path);
  else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, next); }
  return () => { if (was) writeFileSync(path, was); else rmSync(path, { force: true }); };
}

/** The run kind `coding-trial`: no model takes part. */
export async function runTrial(ctx: RunContext) {
  const { app, run, signal } = ctx, t = run.input as unknown as Input, rootId = run.parentId!;
  const { latest } = await environmentTarget(app, rootId, t.requestedBy);
  await requireSandboxHere(app, run.id);
  const saved = savedTour(app, rootId), file = saved && fileOf(fileChanges(saved.patches), t.range);
  if (!file || saved.tour.repos.find((r) => r.space === t.space)?.to !== t.to) throw new HttpError(409, "排队的时候导读重写了，按新的再试一次");
  const tree = await takeTree(ctx, t);
  try {
    await prepareHelper(app, latest, tree, run.id, signal, "试的这一份代码");
    signal.throwIfAborted();
    const check = async (how: string): Promise<Ran> => {
      ctx.event("status", { text: `${how}，跑：${t.command}` });
      const c: Check = await repositoryCommand(app, run, tree, t.command, signal);
      signal.throwIfAborted();
      return { code: c.code, output: c.output.slice(-6000), ms: c.ms };
    };
    const putBack = takeBack(tree.slot ?? tree.path, file, t.range);
    const tried = await check(DONE[t.act]);
    if (tried.code === 0) return { outcome: "passes" satisfies Outcome, tried };
    putBack();
    const plain = await check("没有通过。把代码还原，再跑一遍作对照");
    return { outcome: (plain.code === 0 ? "fails" : "broken") satisfies Outcome, tried, plain };
  } finally {
    await giveBack(app, run.id, t.space, tree.path);
  }
}

const rowsOf = async (app: App, rootId: string) =>
  (await all<{ id: string; status: string; input: string; output: string | null; error: string | null; created_at: string }>(app.db, "select id, status, input, output, error, created_at from runs where parent_id = ? and kind = 'coding-trial' order by created_at desc, id desc limit 200", rootId))
    .map((r) => ({ ...r, input: json<Input>(r.input, {} as Input), output: json<{ outcome?: Outcome; tried?: Ran; plain?: Ran }>(r.output, {}) }));

const last = (r?: Ran) => r?.output.trim().slice(-4000) || null;
/** The newest result for each piece and check, in words. Code that changed since is another piece and starts without one. */
export async function trialsOf(app: App, rootId: string, saved: Saved, pieces: Piece[]): Promise<Trial[]> {
  const out = new Map<string, Trial>();
  for (const { id, status, input: t, output: o, error, created_at } of await rowsOf(app, rootId)) {
    const key = keyOf(t.place), old = saved.tour.repos.find((r) => r.space === t.space)?.to !== t.to;
    if (!pieces.some((p) => p.key === key) || out.has(`${key}:${t.scope}`)) continue;
    const act = DONE[t.act], check = CHECK[t.scope];
    const state = ["queued", "running"].includes(status) ? "waiting" : status === "done" && o.outcome ? o.outcome : "failed";
    const text = {
      waiting: status === "queued" ? `排队等着试：${act}，再跑${check}` : `正在试：${act}，再跑${check}`,
      passes: `${act}以后，${check}照样通过。${t.scope === "tests" ? "完整的检查还没跑。" : "没有检查盯着它，不等于它没用。"}`,
      fails: `${act}以后，${check}不通过；不动它是通过的。`,
      broken: `看不出来：不动这段代码，${check}在临时的副本里也不通过。`,
      failed: status === "cancelled" ? "停下了，没有试完。" : `没有试成：${truncate(error ?? "没有结果", 400)}`,
    }[state];
    out.set(`${key}:${t.scope}`, { id, key, at: created_at, scope: t.scope, command: t.command, state, text, output: state === "fails" ? last(o.tried) : state === "broken" ? last(o.plain) : null, old });
  }
  return [...out.values()];
}
