import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { answerAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { trySettleCodeChain } from "../../../src/loops/coding/tasks/code-chain.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { applyCodeRun, codeDiffView, codePatches, worktreesOf } from "../../../src/loops/coding/code.ts";
import { headsAt, recordCheckpoint, workPatches } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { finishSync, hasSyncStash, implicitBase, moveToTarget, popWip, pushSyncStash, syncInProgress, syncWorktree, type Resolver } from "../../../src/loops/coding/branch/code-sync.ts";
import { __testHandlers, addRunEvent, createRun, runUser, getRun, listRuns, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import type { WorktreeRef } from "../../../src/loops/coding/branch/worktree-index.ts";
import { git, refreshDefaultBaseRef } from "../../../src/core/git.ts";
import { branchStatus, placeOnBranch, planBranch, changeBase, squashWorkBranch } from "../../../src/loops/coding/branch/code-branch.ts";
import { hostRemote } from "../../../src/loops/coding/branch/delegation-remote.ts";
import { run as sql, dbLater, one } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>, root: string, remote: string, wtPath: string, wt: WorktreeRef;
function sh(cwd: string, ...args: string[]) {
  const r = git(cwd, args);
  if (!r.ok) throw new Error(r.stderr);
  return r.stdout.trim();
}
const commit = (cwd: string, file: string, text: string, msg: string) => {
  writeFileSync(join(cwd, file), text);
  sh(cwd, "add", file);
  sh(cwd, "commit", "-qm", msg);
  return sh(cwd, "rev-parse", "HEAD");
};
/** Stands in for the coding Agent: takes "ours" plus "theirs" in every conflicted file. */
const bothSides: Resolver = async (files) => {
  for (const f of files) {
    const text = readFileSync(join(wtPath, f), "utf8").replace(/^(<{7}|={7}|>{7}).*\n/gm, "");
    writeFileSync(join(wtPath, f), text);
  }
};
const giveUp: Resolver = async () => {};
const noop = () => {};

beforeEach(async () => {
  app = await testApp();
  root = join(app.home, "repo");
  remote = join(app.home, "remote.git");
  mkdirSync(root);
  mkdirSync(remote);
  sh(remote, "init", "--bare", "-q");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.name", "Example");
  sh(root, "config", "user.email", "example@example.com");
  // Byte-exact files on Windows too (a global autocrlf would rewrite line ends on checkout).
  sh(root, "config", "core.autocrlf", "false");
  commit(root, "rules.txt", "refund: all lines\n", "initial");
  sh(root, "remote", "add", "origin", remote);
  sh(root, "push", "-q", "origin", "main");
  sh(root, "branch", "feature/refund");
  sh(root, "push", "-q", "origin", "feature/refund");
  wtPath = join(app.home, "work");
  const start = sh(root, "rev-parse", "feature/refund");
  sh(root, "worktree", "add", "-q", "-b", "omem/r1", wtPath, start);
  wt = { space: "shop", path: wtPath, branch: "omem/r1", base: start, start, targetBranch: "feature/refund" };
}, 60000);
// A reviewer's Agent process may still be exiting (Windows keeps its directory busy): leave the temp dir then.
afterEach(() => { app.db.close(); try { rmSync(app.home, { recursive: true, force: true }); } catch { /* still in use */ } });

describe("Git sync before coding", { timeout: 60000 }, () => {
  it.each(["merge", "rebase"] as const)("skips %s when the target is already included despite a stale start", async mode => {
    const target = commit(root, "shared.txt", "shared\n", "target advances");
    sh(root, "branch", "-f", "feature/refund", target); sh(wtPath, "merge", "--ff-only", target);
    const accepted = commit(wtPath, "accepted.txt", "accepted\n", "accepted work");
    writeFileSync(join(wtPath, "rules.txt"), "staged\n"); sh(wtPath, "add", "rules.txt");
    writeFileSync(join(wtPath, "rules.txt"), "unstaged too\n"); writeFileSync(join(wtPath, "notes.txt"), "untracked work\n");
    const before = [sh(wtPath, "status", "--porcelain"), sh(wtPath, "diff", "--cached"), sh(wtPath, "diff")];
    expect(await moveToTarget(root, wt, async () => { throw new Error("unexpected conflicts"); }, mode)).toMatchObject({ moved: false, stopped: null });
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(accepted);
    expect([sh(wtPath, "status", "--porcelain"), sh(wtPath, "diff", "--cached"), sh(wtPath, "diff")]).toEqual(before);
    expect(syncInProgress(wtPath)).toBeNull();
  });

  it("merges a diverged target by default, resolving the combined conflicts once", async () => {
    const first = commit(wtPath, "rules.txt", "feature one\n", "feature one");
    const last = commit(wtPath, "rules.txt", "feature two\n", "feature two");
    sh(root, "checkout", "-q", "feature/refund");
    const target = commit(root, "rules.txt", "target version\n", "target update");
    const seen: string[][] = [];
    expect(await moveToTarget(root, wt, async (files, label) => { seen.push(files); await bothSides(files, label); })).toMatchObject({ moved: true, stopped: null, start: target });
    expect(seen).toEqual([["rules.txt"]]);
    expect(sh(wtPath, "log", "-1", "--format=%P").split(" ")).toEqual([last, target]);
    expect(git(wtPath, ["merge-base", "--is-ancestor", first, "HEAD"]).ok).toBe(true);
  });

  it("rebases only after the actual shared ancestor when rebase is explicitly requested", async () => {
    const shared = commit(root, "rules.txt", "shared\n", "shared history");
    sh(root, "branch", "-f", "feature/refund", shared); sh(wtPath, "merge", "--ff-only", shared);
    commit(wtPath, "feature.txt", "feature\n", "feature change");
    sh(root, "checkout", "-q", "feature/refund");
    const target = commit(root, "rules.txt", "updated target\n", "target changes shared text");
    writeFileSync(join(wtPath, "draft.txt"), "pending draft\n");
    expect(await moveToTarget(root, wt, async () => { throw new Error("shared history replayed"); }, "rebase")).toMatchObject({ stopped: null, start: target, wip: true });
    expect(sh(wtPath, "log", "--format=%s", `${target}..HEAD`)).toBe("feature change");
    expect(sh(wtPath, "diff", "--cached", "--name-only")).toBe("draft.txt");
  });
  it.each(["main", "master", "preonline"])("starts from origin's updated default %s without changing the owner's checkout", async (branch) => {
    if (branch !== "main") sh(root, "branch", "-m", "main", branch);
    sh(remote, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
    const old = sh(root, "rev-parse", "HEAD");
    commit(root, "upstream.txt", "new upstream code\n", "upstream update");
    const latest = sh(root, "rev-parse", "HEAD");
    sh(root, "push", "origin", branch);
    sh(root, "reset", "--hard", old);
    const repo = await createSpace(app, { id: "shop", name: "示例商城", kind: "repo", rootPath: root });
    const plan = await planBranch(repo, "r_new", { name: "feature/new" }, hostRemote);
    expect(plan.base).toBe(latest);
    expect(plan.cutFrom).toBe(branch);
    expect(sh(root, "rev-parse", "HEAD")).toBe(old);
    const result = await syncWorktree(root, wt, { pull: true, onto: (await refreshDefaultBaseRef(root))!, fetch: hostRemote.fetch }, giveUp, noop);
    expect(result.stopped).toBeNull();
    expect(sh(wtPath, "show", "HEAD:upstream.txt")).toBe("new upstream code");
    expect(changeBase(wtPath, { ...wt, cutFrom: branch })).toBe(latest);
  });

  it("preserves an interrupted cherry-pick at round entry, resolves it before stashing and continues the sequence", async () => {
    const picked = commit(root, "rules.txt", "refund: picked rule\n", "picked rule");
    const next = commit(root, "followup.txt", "keep the second commit\n", "next picked commit");
    commit(wtPath, "rules.txt", "refund: local rule\n", "local rule");
    writeFileSync(join(wtPath, "notes.txt"), "unrelated work stays\n");
    expect(git(wtPath, ["cherry-pick", picked, next]).ok).toBe(false);
    expect(syncInProgress(wtPath)).toBe("cherry-pick");
    const before = sh(wtPath, "rev-parse", "HEAD");
    expect(placeOnBranch(root, wt)).toContain("没做完的同步");
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(before);
    expect(sh(wtPath, "diff", "--name-only", "--diff-filter=U")).toBe("rules.txt");
    const r = await syncWorktree(root, wt, { fetch: false }, bothSides, noop);
    expect(r.stopped).toBeNull();
    expect(r.steps[0]).toMatchObject({ label: "继续未完成的 cherry-pick", conflicts: ["rules.txt"] });
    expect(syncInProgress(wtPath)).toBeNull();
    expect(readFileSync(join(wtPath, "rules.txt"), "utf8")).toContain("local rule");
    expect(readFileSync(join(wtPath, "rules.txt"), "utf8")).toContain("picked rule");
    expect(readFileSync(join(wtPath, "notes.txt"), "utf8")).toBe("unrelated work stays\n");
    expect(readFileSync(join(wtPath, "followup.txt"), "utf8")).toBe("keep the second commit\n");
    expect(placeOnBranch(root, wt)).toContain("你在分支");
  });

  it("从带符号链接的上级目录接回同一工作树时保留分支和提交", () => {
    const alias = join(app.home, "linked");
    symlinkSync(app.home, alias, "junction");
    const tip = commit(wtPath, "rules.txt", "refund: updated\n", "update rules");
    expect(placeOnBranch(root, { ...wt, path: join(alias, "work") })).toContain("你在分支");
    expect(sh(wtPath, "symbolic-ref", "HEAD")).toBe("refs/heads/" + wt.branch);
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(tip);
  });

  it("another worktree's sync stash does not keep this one off the branch tip", async () => {
    // A pooled slot left on an old commit; another worktree of the same repository stopped mid-sync.
    const old = sh(wtPath, "rev-parse", "HEAD");
    const other = join(app.home, "other");
    sh(root, "worktree", "add", "-q", "--detach", other, old);
    writeFileSync(join(other, "draft.txt"), "someone else's work\n");
    pushSyncStash(other);
    expect(hasSyncStash(other)).toBe(true);
    expect(hasSyncStash(wtPath)).toBe(false);
    const tip = commit(root, "rules.txt", "refund: newer rule\n", "newer rule on main");
    sh(wtPath, "checkout", "-q", "--detach", old);
    sh(root, "branch", "-f", "omem/r1", tip);
    expect(placeOnBranch(root, wt)).toContain("你在分支");
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(tip);
    expect(existsSync(join(wtPath, "draft.txt"))).toBe(false);
    expect(hasSyncStash(other)).toBe(true);
  });

  it("keeps this run's commits not yet put back on the branch; a freshly leased workspace starts from the tip", async () => {
    // A peer Agent committed on the detached HEAD while the branch is checked out where the owner runs it.
    const tip = sh(wtPath, "rev-parse", "HEAD");
    sh(wtPath, "checkout", "-q", "--detach");
    const applied = join(app.home, "applied");
    sh(root, "worktree", "add", "-q", applied, "omem/r1");
    const work = commit(wtPath, "rules.txt", "refund: peer rule\n", "peer commit");
    expect(placeOnBranch(root, wt)).toContain("还没放回分支");
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(work);
    expect(sh(root, "rev-parse", "omem/r1")).toBe(tip);
    // The same state in a workspace just leased (another run's leftovers): back to the tip.
    expect(placeOnBranch(root, wt, { fresh: true })).toContain("游离 HEAD");
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(tip);

    // Branch checked out nowhere else: it is fast-forwarded to the commits and checked out.
    sh(wtPath, "checkout", "-q", "--detach", work);
    sh(root, "worktree", "remove", "--force", applied);
    expect(placeOnBranch(root, wt)).toContain("已快进");
    expect(sh(wtPath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("omem/r1");
    expect(sh(root, "rev-parse", "omem/r1")).toBe(work);
  });

  it("keeps unresolved picks for a later round and skips a pick resolved to an empty change", async () => {
    const picked = commit(root, "rules.txt", "refund: picked rule\n", "picked rule");
    commit(wtPath, "rules.txt", "refund: local rule\n", "local rule");
    expect(git(wtPath, ["cherry-pick", picked]).ok).toBe(false);
    const r = await syncWorktree(root, wt, { fetch: false }, giveUp, noop);
    expect(r.stopped).toMatchObject({ op: "cherry-pick", conflicts: ["rules.txt"] });
    expect(syncInProgress(wtPath)).toBe("cherry-pick");
    expect(await finishSync(wtPath, "继续", async () => {
      sh(wtPath, "checkout", "--ours", "rules.txt");
      sh(wtPath, "add", "rules.txt");
    })).toBeNull();
    expect(syncInProgress(wtPath)).toBeNull();
    expect(readFileSync(join(wtPath, "rules.txt"), "utf8")).toBe("refund: local rule\n");
  });

  it("resumes a conflicted revert without switching away from its index", async () => {
    const reverted = commit(wtPath, "rules.txt", "refund: first rule\n", "first rule");
    commit(wtPath, "rules.txt", "refund: second rule\n", "second rule");
    expect(git(wtPath, ["revert", "--no-edit", reverted]).ok).toBe(false);
    expect(syncInProgress(wtPath)).toBe("revert");
    expect(placeOnBranch(root, wt)).toContain("没做完的同步");
    expect(await finishSync(wtPath, "继续撤销", bothSides)).toBeNull();
    expect(syncInProgress(wtPath)).toBeNull();
    expect(readFileSync(join(wtPath, "rules.txt"), "utf8")).toContain("second rule");
  });

  it("merges another branch, sends its conflicts to the resolver and finishes the merge", async () => {
    commit(root, "rules.txt", "refund: shipped lines\n", "main changes the rule");
    commit(wtPath, "rules.txt", "refund: unshipped lines\n", "feature changes the rule");
    const seen: string[][] = [];
    const r = await syncWorktree(root, wt, { onto: "main", fetch: false }, async (files, label) => { seen.push(files); await bothSides(files, label); }, noop);
    expect(r.stopped).toBeNull();
    expect(seen).toEqual([["rules.txt"]]);
    expect(r.steps[0]).toMatchObject({ label: "合并 main", conflicts: ["rules.txt"] });
    expect(syncInProgress(wtPath)).toBeNull();
    // A merge commit with both parents, and both sides kept.
    expect(sh(wtPath, "log", "-1", "--format=%P").split(" ")).toHaveLength(2);
    expect(readFileSync(join(wtPath, "rules.txt"), "utf8")).toBe("refund: unshipped lines\nrefund: shipped lines\n");
  });

  it("stops on conflicts the resolver leaves, and finishes once the owner resolved them", async () => {
    commit(root, "rules.txt", "refund: shipped lines\n", "main");
    commit(wtPath, "rules.txt", "refund: unshipped lines\n", "feature");
    const r = await syncWorktree(root, wt, { onto: "main", mode: "rebase", fetch: false }, giveUp, noop);
    expect(r.stopped).toMatchObject({ op: "rebase", conflicts: ["rules.txt"] });
    expect(syncInProgress(wtPath)).toBe("rebase");
    // The owner edits the file and stages it; continuing needs no resolver.
    writeFileSync(join(wtPath, "rules.txt"), "refund: shipped lines only\n");
    sh(wtPath, "add", "rules.txt");
    expect(await finishSync(wtPath, "继续", giveUp)).toBeNull();
    expect(syncInProgress(wtPath)).toBeNull();
    // Rebased: linear history on top of main.
    expect(sh(wtPath, "merge-base", "--is-ancestor", sh(root, "rev-parse", "main"), "HEAD")).toBe("");
    expect(sh(wtPath, "log", "-1", "--format=%P").split(" ")).toHaveLength(1);
  });

  it("takes in origin's copy of the branch it was cut from, not a local one carrying unpushed commits", async () => {
    const pushed = commit(root, "shared.txt", "shared\n", "main moves on origin");
    sh(root, "push", "-q", "origin", "main");
    // An old delegation committed straight onto the local main and never pushed.
    commit(root, "stale.txt", "half-done\n", "unpushed experiment");
    sh(root, "fetch", "-q", "origin");
    expect(implicitBase(root, "main")).toBe("origin/main");
    const r = await syncWorktree(root, wt, { onto: implicitBase(root, "main"), fetch: hostRemote.fetch }, giveUp, noop);
    expect(r.stopped).toBeNull();
    expect(git(wtPath, ["merge-base", "--is-ancestor", pushed, "HEAD"]).ok).toBe(true);
    expect(existsSync(join(wtPath, "stale.txt"))).toBe(false);
    // No origin copy (a repository without origin, or a branch only kept locally): the local one.
    sh(root, "branch", "local-only");
    expect(implicitBase(root, "local-only")).toBe("local-only");
  });

  it("pulls the target branch's remote commits by fast-forward, and keeps work already in the worktree", async () => {
    // Someone pushed to the target branch from elsewhere.
    const other = join(app.home, "other");
    sh(app.home, "clone", "-q", "-b", "feature/refund", remote, other);
    sh(other, "config", "core.autocrlf", "false"); sh(other, "config", "user.name", "Other"); sh(other, "config", "user.email", "other@example.com");
    const pushed = commit(other, "notes.txt", "from a colleague\n", "colleague");
    sh(other, "push", "-q", "origin", "feature/refund");
    // Uncommitted work of an earlier round.
    writeFileSync(join(wtPath, "draft.txt"), "work in progress\n");
    const r = await syncWorktree(root, wt, { pull: true, fetch: hostRemote.fetch }, giveUp, noop);
    expect(r.stopped).toBeNull();
    expect(r.steps[0].label).toMatch(/快进/);
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(pushed);
    expect(readFileSync(join(wtPath, "draft.txt"), "utf8")).toBe("work in progress\n");
    expect(sh(wtPath, "stash", "list")).toBe("");
  });

  it("moves unapplied work onto the target's newer commit and puts it back staged", async () => {
    writeFileSync(join(wtPath, "rules.txt"), "refund: unshipped lines\n");
    const newer = commit(root.replace(/repo$/, "repo"), "other.txt", "x\n", "target moves");
    // root is on main; move the target branch itself forward.
    sh(root, "branch", "-f", "feature/refund", newer);
    const m = await moveToTarget(root, wt, giveUp, "rebase");
    expect(m).toMatchObject({ moved: true, stopped: null, start: newer, wip: true });
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(newer);
    expect(sh(wtPath, "diff", "--cached", "--name-only")).toBe("rules.txt");
  });

  it("an interrupted move finishes with the work back as staged changes", async () => {
    writeFileSync(join(wtPath, "rules.txt"), "refund: unshipped lines\n");
    sh(root, "checkout", "-q", "feature/refund");
    const newer = commit(root, "rules.txt", "refund: shipped lines\n", "target changes the rule too");
    sh(root, "checkout", "-q", "main");
    const m = await moveToTarget(root, wt, giveUp, "rebase");
    expect(m.stopped?.conflicts).toEqual(["rules.txt"]);
    writeFileSync(join(wtPath, "rules.txt"), "refund: shipped and unshipped lines\n");
    sh(wtPath, "add", "rules.txt");
    expect(await finishSync(wtPath, "继续", giveUp)).toBeNull();
    popWip(wtPath);
    expect(sh(wtPath, "rev-parse", "HEAD")).toBe(newer);
    expect(sh(wtPath, "diff", "--cached")).toContain("+refund: shipped and unshipped lines");
  });
});

describe("applying synced work", { timeout: 60000 }, () => {
  async function finished(syncHead: string, patch: string) {
    await createSpace(app, { id: "shop", name: "项目 A", kind: "repo", rootPath: root });
    const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "应用同步结果", input: { task: "应用", repos: ["shop"], fromBranches: { shop: "feature/refund" } } });
    await sql(app.db, "update runs set status='done' where id=?", r.id);
    mkdirSync(join(app.runsDir, r.id, "patches"), { recursive: true });
    writeFileSync(join(app.runsDir, r.id, "patches", "shop.patch"), patch);
    await setRunOutput(app, r.id, { worktrees: [{ ...wt, syncHead }], repos: [{ space: "shop", diffBytes: patch.length }] });
    return r.id;
  }

  it.each(["within", "ahead"])("applies when the target advanced %s the synced history", async relation => {
    const shared = commit(root, "shared.txt", "shared\n", "shared update");
    sh(root, "branch", "-f", "feature/refund", shared); sh(root, "checkout", "-q", "feature/refund");
    sh(wtPath, "merge", "--ff-only", shared);
    const synced = commit(wtPath, "synced.txt", "synced\n", "sync result");
    let expected = synced;
    if (relation === "ahead") { sh(root, "merge", "--ff-only", synced); expected = commit(root, "later.txt", "later\n", "later target update"); }
    writeFileSync(join(wtPath, "rules.txt"), "new rule\n");
    const id = await finished(synced, git(wtPath, ["diff", "--binary", "HEAD"]).stdout);
    expect((await applyCodeRun(app, id)).applied).toBe(true);
    expect(sh(root, "rev-parse", "HEAD")).toBe(expected);
    expect(readFileSync(join(root, "rules.txt"), "utf8")).toBe("new rule\n");
  });

  it("restores the actual receiving head on preflight failure and preserves pending changes", async () => {
    const shared = commit(root, "shared.txt", "shared\n", "shared update");
    sh(root, "branch", "-f", "feature/refund", shared); sh(root, "checkout", "-q", "feature/refund"); sh(wtPath, "merge", "--ff-only", shared);
    const synced = commit(wtPath, "synced.txt", "synced\n", "sync result");
    writeFileSync(join(wtPath, "rules.txt"), "new rule\n");
    const id = await finished(synced, git(wtPath, ["diff", "--binary", "HEAD"]).stdout);
    writeFileSync(join(root, "rules.txt"), "user pending change\n");
    await expect(applyCodeRun(app, id)).rejects.toThrow(/无法干净应用/);
    expect(sh(root, "rev-parse", "HEAD")).toBe(shared);
    expect(readFileSync(join(root, "rules.txt"), "utf8")).toBe("user pending change\n");
    expect(existsSync(join(root, "synced.txt"))).toBe(false);
    expect(existsSync(join(root, "shared.txt"))).toBe(true);
  });
  it("fast-forwards the target branch to the sync commits, then applies the patch; refuses when the target moved", async () => {
    await createSpace(app, { id: "shop", name: "项目 A", kind: "repo", rootPath: root });
    commit(root, "main.txt", "main\n", "main moves");
    const r1 = await syncWorktree(root, wt, { onto: "main", fetch: false }, giveUp, noop);
    expect(r1.stopped).toBeNull();
    const syncHead = sh(wtPath, "rev-parse", "HEAD");
    writeFileSync(join(wtPath, "rules.txt"), "refund: unshipped lines\n");
    sh(wtPath, "add", "-A");
    const patch = git(wtPath, ["diff", "--cached", "--no-color", "HEAD"]).stdout;
    const make = async () => {
      const run = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "合并 main 并改规则", input: { task: "x", repos: ["shop"], fromBranches: { shop: "feature/refund" } } });
      await sql(app.db, "update runs set status='done' where id=?", run.id);
      mkdirSync(join(app.runsDir, run.id, "patches"), { recursive: true });
      writeFileSync(join(app.runsDir, run.id, "patches", "shop.patch"), patch);
      await setRunOutput(app, run.id, { worktrees: [{ ...wt, syncHead }], repos: [{ space: "shop", diffStat: "", diffBytes: patch.length, check: null }] });
      return run.id;
    };
    const id = await make();
    const res = await applyCodeRun(app, id);
    const target = res.targets[0];
    expect(target.branch).toBe("feature/refund");
    expect(sh(target.path, "rev-parse", "HEAD")).toBe(syncHead);
    expect(readFileSync(join(target.path, "rules.txt"), "utf8")).toBe("refund: unshipped lines\n");
    expect(readFileSync(join(target.path, "main.txt"), "utf8")).toBe("main\n");

    // A second delegation whose target moved meanwhile: the sync commits cannot be fast-forwarded.
    sh(target.path, "checkout", "-q", "--", "rules.txt");
    commit(target.path, "late.txt", "late\n", "someone commits on the target");
    const wt2 = join(app.home, "work2");
    sh(root, "worktree", "add", "-q", "-b", "omem/r2", wt2, syncHead);
    wt = { ...wt, path: wt2, branch: "omem/r2", start: syncHead };
    commit(wt2, "x.txt", "x\n", "a sync commit");
    const head2 = sh(wt2, "rev-parse", "HEAD");
    const run2 = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "第二次", input: { task: "x", repos: ["shop"], fromBranches: { shop: "feature/refund" } } });
    await sql(app.db, "update runs set status='done' where id=?", run2.id);
    await setRunOutput(app, run2.id, { worktrees: [{ ...wt, syncHead: head2 }], repos: [] });
    await expect(applyCodeRun(app, run2.id)).rejects.toThrow(/新提交/);
  });
});

describe("a sync-only delegation, end to end", { timeout: 120000 }, () => {
  const exec = async (id: string) => {
    await sql(app.db, "update runs set status = 'running' where id = ?", id);
    return __testHandlers.get("code")!({
      app, run: await getRun(app, id), signal: new AbortController().signal,
      event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)),
      output: (data) => setRunOutput(app, id, data),
    }) as Promise<{ verdict: string }>;
  };
  const delegate = async (conflict: "resolve" | "giveup", opts: { parentId?: string; input?: Record<string, unknown>; env?: Record<string, string> } = {}) => {
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review", FAKE_CONFLICT: conflict, ...opts.env }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    await createSpace(app, { id: "shop", name: "项目 A", kind: "repo", rootPath: root });
    commit(root, "rules.txt", "refund: shipped lines\n", "main changes the rule");
    sh(root, "checkout", "-q", "feature/refund");
    commit(root, "rules.txt", "refund: unshipped lines\n", "feature changes the rule");
    sh(root, "checkout", "-q", "main");
    return createRun(app, { userId: await runUser(app, opts.parentId ?? null), kind: "code", spaceId: "shop", title: "把 main 合并到 feature/refund", input: { task: "合并 main，解决冲突", repos: ["shop"], fromBranches: { shop: "feature/refund" }, sync: { onto: "main", fetch: false }, syncOnly: true, ...opts.input }, parentId: opts.parentId });
  };

  const assistant = async () => {
    const thread = await createThread(app, { channel: "web", spaceId: "personal", userId: "owner" });
    const ask = await createRun(app, { userId: "owner", kind: "ask", title: "交办", input: { conversationId: thread.id }, lane: thread.id });
    const finish = async (id: string) => {
      await sql(app.db, "update runs set status='done' where id=?", id);
      expect(await trySettleCodeChain(app, id)).toBe(true);
      return (await listRuns(app, { kind: "ask" })).find(r => r.parentId === ask.id && r.input.handoff)!;
    };
    const tool = async (id: string, name: string, args: Record<string, unknown>) => {
      const turn = (await listRuns(app, { kind: "ask" })).find(r => r.parentId === ask.id && r.input.handoff)!;
      return callTool({ userId: "owner", app, runId: turn.id, role: "assistant", actor: "agent", spaceId: "personal", spaces: null, tools: null }, name, { run_id: id, ...args });
    };
    return { thread, ask, finish, tool };
  };

  it("a retry without a sync request recovers a pick before starting the normal coder", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const failed = await delegate("resolve");
      await sql(app.db, "update runs set status = 'failed' where id = ?", failed.id);
      const picked = sh(root, "rev-parse", "main");
      commit(wtPath, "rules.txt", "refund: local rule\n", "local rule");
      writeFileSync(join(wtPath, "notes.txt"), "keep previous work\n");
      expect(git(wtPath, ["cherry-pick", picked]).ok).toBe(false);
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "继续退款改动", input: { task: "继续原任务", repos: ["shop"], fromBranches: { shop: "feature/refund" }, reviewTier: "light", retryOf: failed.id } });
      await setRunOutput(app, r.id, { worktrees: [{ ...wt, commits: true }] });
      await exec(r.id);
      expect(syncInProgress(wtPath)).toBeNull();
      expect(String((await getRun(app, r.id)).output.coderSummary)).toContain("继续未完成的 cherry-pick");
      expect(readFileSync(join(wtPath, "notes.txt"), "utf8")).toBe("keep previous work\n");
    } finally { await server.close(); }
  });

  it("every coding round first pulls what others pushed to the target branch, and leaves main out of a branch the person picked", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      await delegate("resolve");
      // main moved on origin too: a branch the person picked (a release branch, say) does not take it in.
      sh(root, "push", "-q", "origin", "main");
      const mainTip = sh(root, "rev-parse", "main");
      const other = join(app.home, "other");
      sh(app.home, "clone", "-q", "-b", "feature/refund", remote, other);
      sh(other, "config", "core.autocrlf", "false"); sh(other, "config", "user.name", "Other"); sh(other, "config", "user.email", "other@example.com");
      const pushed = commit(other, "notes.txt", "from a colleague\n", "colleague");
      sh(other, "push", "-q", "origin", "feature/refund");
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "退款只按未发货行", input: { task: "退款只按未发货的行计算", repos: ["shop"], fromBranches: { shop: "feature/refund" }, reviewTier: "light" } });
      await exec(r.id);
      const [w] = await worktreesOf(app, r.id);
      expect(sh(w.path, "merge-base", "--is-ancestor", pushed, "HEAD")).toBe("");
      expect(readFileSync(join(w.path, "notes.txt"), "utf8")).toBe("from a colleague\n");
      expect(String((await getRun(app, r.id)).output.coderSummary)).toMatch(/## Git 同步\n\n(拉取|合并) origin\/feature\/refund/);
      expect(git(w.path, ["merge-base", "--is-ancestor", mainTip, "HEAD"]).ok).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("commits each round on the work branch, and confirming pushes it", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      await delegate("resolve");
      const before = sh(root, "rev-parse", "feature/refund");
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "退款只按未发货行", input: { task: "退款只按未发货的行计算", repos: ["shop"], fromBranches: { shop: "feature/refund" }, reviewTier: "light" } });
      await exec(r.id);
      const [w] = await worktreesOf(app, r.id);
      expect(w).toMatchObject({ commits: true, branch: "feature/refund" });
      // What the Agent left uncommitted is a commit on the branch; the workspace is clean and detached.
      expect(sh(root, "log", "-1", "--format=%s", "feature/refund")).toContain("第 1 轮没提交的改动");
      expect(sh(root, "show", "feature/refund:refund.ts")).toContain("round = 1");
      expect(sh(w.path, "status", "--porcelain")).toBe("");
      expect(git(w.path, ["symbolic-ref", "-q", "HEAD"]).ok).toBe(false);
      // The diff the reviewers saw is the branch since the work began.
      expect(readFileSync(join(app.runsDir, r.id, "patches", "shop.patch"), "utf8")).toContain("round = 1");
      expect(sh(root, "merge-base", "--is-ancestor", before, "feature/refund")).toBe("");
      await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
      const res = await applyCodeRun(app, r.id) as Awaited<ReturnType<typeof applyCodeRun>> & { pushed: { branch: string }[] };
      expect(res.pushed.map((p) => p.branch)).toEqual(["feature/refund"]);
      expect(sh(remote, "rev-parse", "feature/refund")).toBe(sh(root, "rev-parse", "feature/refund"));
      expect(sh(root, "rev-parse", "--abbrev-ref", "feature/refund@{upstream}")).toBe("origin/feature/refund");
      expect(existsSync(w.path)).toBe(false);
      expect((await getRun(app, r.id)).output.appliedAt).toBeTruthy();
    } finally {
      await server.close();
    }
  });

  it("the coding Agent resolves the conflict; the merge is on the work branch", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = await delegate("resolve");
      expect((await exec(r.id)).verdict).toBe("synced");
      await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
      const out = (await getRun(app, r.id)).output as { coderSummary: string };
      expect(out.coderSummary).toMatch(/合并 main，解决了 1 个冲突文件/);
      expect(out.coderSummary).toContain("rules.txt");
      expect(sh(root, "log", "-1", "--format=%P", "feature/refund").split(" ")).toHaveLength(2);
      expect(sh(root, "show", "feature/refund:rules.txt")).toBe("refund: unshipped lines\nrefund: shipped lines");
      await applyCodeRun(app, r.id);
      expect(sh(remote, "rev-parse", "feature/refund")).toBe(sh(root, "rev-parse", "feature/refund"));
    } finally {
      await server.close();
    }
  });

  it("hands a stopped sync to the assistant, who can relay, withdraw, or abort it", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const { ask, thread, finish, tool } = await assistant();
      const r = await delegate("giveup", { parentId: ask.id });
      const shown: string[] = [];
      app.events.on("outlet-ask", a => shown.push(a.id));
      expect((await exec(r.id)).verdict).toBe("sync-conflict");
      const [w] = await worktreesOf(app, r.id);
      expect(syncInProgress(w.path)).toBe("merge");
      expect(await listAsks(app, { userId: "owner", status: "pending" })).toEqual([]);
      expect(shown).toEqual([]);
      const handoff = await finish(r.id);
      expect(handoff.input.handoff).toMatchObject({ kind: "code", runId: r.id });
      const body = (await one(app.db, "select text from messages where id=?", (handoff.input.messageIds as string[])[0]))?.text;
      expect(body).toEqual(expect.stringMatching(/仓库 shop，合并 main：rules\.txt/));
      expect(body).toContain("sync_abort");
      const relay = { action: "sync_owner", note: "需要你决定是否保留旧订单的退款规则。" };
      expect((await tool(r.id, "settle_code_task", relay)).isError).toBe(false);
      const [first] = await listAsks(app, { runId: r.id, status: "pending" });
      expect(first).toMatchObject({ handler: "code-sync", conversationId: thread.id });
      expect(first.question).toContain("1 个冲突文件");
      expect(first.question).toContain(relay.note);
      expect(first.question).not.toContain(w.path);
      expect(shown).toEqual([first.id]);
      expect((await tool(r.id, "withdraw_ask", { ask_id: first.id })).isError).toBe(false);
      expect((await getAsk(app, first.id)).status).toBe("cancelled");
      expect(syncInProgress(w.path)).toBe("merge");
      expect((await tool(r.id, "settle_code_task", relay)).isError).toBe(false);
      const [second] = await listAsks(app, { runId: r.id, status: "pending" });
      expect(second.id).not.toBe(first.id);
      expect((await tool(r.id, "settle_code_task", { action: "sync_abort", note: "这次不必合入主分支。" })).isError).toBe(false);
      expect(syncInProgress(w.path)).toBeNull();
      expect((await getRun(app, r.id)).output).toMatchObject({ syncPending: null, verdict: "sync-aborted" });
      expect((await getAsk(app, second.id)).status).toBe("cancelled");
      await expect(answerAsk(app, second.id, { choice: 0, by: "owner" })).rejects.toThrow(/失效/);
      expect((await tool(r.id, "settle_code_task", relay)).isError).toBe(true);
    } finally { await server.close(); }
  });

  it("passes the assistant's conflict instructions to the next resolver without resetting the budget", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const { ask, finish, tool } = await assistant();
      const note = "保留两边的规则，分别适用于已发货和未发货行。";
      const r = await delegate("giveup", { parentId: ask.id, env: { FAKE_CONFLICT_NOTE: note } });
      expect((await exec(r.id)).verdict).toBe("sync-conflict");
      await finish(r.id);
      const decide = () => tool(r.id, "settle_code_task", { action: "sync_retry", note });
      app.config.agents.autoAdvance.codeRounds = 1;
      expect((await decide()).text).toContain("未另开一轮");
      expect(await listRuns(app, { kind: "code" })).toHaveLength(1);
      app.config.agents.autoAdvance.codeRounds = 2;
      expect((await decide()).text).toContain("第 2 轮已排上");
      const next = (await listRuns(app, { kind: "code" })).find(x => x.input.continueFrom === r.id)!;
      expect(next.input).toMatchObject({ syncResume: true, syncAssistantNote: note, round: 2 });
      expect((await exec(next.id)).verdict).toBe("synced");
      expect((await getRun(app, r.id)).output.syncPending).toBeNull();
    } finally { await server.close(); }
  });

  it("resumes the original task after aborting the implicit sync without trying the same merge again", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const { ask, finish, tool } = await assistant();
      const log = join(app.home, "coder-log");
      const task = "退款金额按订单行计算";
      const r = await delegate("giveup", { parentId: ask.id, input: { sync: undefined, syncOnly: false, task, taskMode: true, maxRounds: 2 }, env: { FAKE_CODER_LOG: log } });
      sh(root, "push", "-q", "origin", "main:feature/refund");
      expect((await exec(r.id)).verdict).toBe("sync-conflict");
      expect(existsSync(log)).toBe(false);
      await finish(r.id);
      expect((await tool(r.id, "settle_code_task", { action: "sync_abort", resume: true, note: "基于现有工作分支改原问题。" })).text).toContain("第 2 轮已排上");
      const next = (await listRuns(app, { kind: "code" })).find(x => x.input.continueFrom === r.id)!;
      expect(next.input).toMatchObject({ skipImplicitSync: true, round: 2 });
      expect((await exec(next.id)).verdict).not.toBe("sync-conflict");
      expect(readFileSync(log, "utf8")).toContain(task);
      expect(readFileSync(log, "utf8")).toContain("plan_tasks");
    } finally { await server.close(); }
  });

  it("what a manual delegation's Agent leaves goes to the owner; their “continue” finishes it in a next round", async () => {
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = await delegate("giveup");
      expect((await exec(r.id)).verdict).toBe("sync-conflict");
      await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
      const [ask] = await listAsks(app, { runId: r.id, status: "pending" });
      expect(ask.options.map((o) => o.label)).toEqual(["已解决，继续", "放弃这次同步"]);
      const [w] = await worktreesOf(app, r.id);
      expect(ask.question).toContain(w.path);
      await expect(applyCodeRun(app, r.id)).rejects.toThrow(/冲突/);
      // The owner resolves it in the worktree.
      writeFileSync(join(w.path, "rules.txt"), "refund: shipped lines only\n");
      sh(w.path, "add", "rules.txt");
      await answerAsk(app, ask.id, { choice: 0, by: "owner" });
      const next = (await listRuns(app, { kind: "code" })).find((x) => (x.input as { continueFrom?: string }).continueFrom === r.id)!;
      expect(next.input).toMatchObject({ syncResume: true, syncOnly: true });
      expect((await exec(next.id)).verdict).toBe("synced");
      await sql(app.db, "update runs set status = 'done' where id = ?", next.id);
      expect(sh(root, "show", "feature/refund:rules.txt")).toBe("refund: shipped lines only");
    } finally {
      await server.close();
    }
  });
});

describe("a reused branch far behind origin", { timeout: 120000 }, () => {
  const exec = async (id: string) => {
    await sql(app.db, "update runs set status = 'running' where id = ?", id);
    return __testHandlers.get("code")!({
      app, run: await getRun(app, id), signal: new AbortController().signal,
      event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)),
      output: (data) => setRunOutput(app, id, data),
    }) as Promise<{ verdict: string }>;
  };
  /** Colleagues push `n` commits (a file each) to origin/feature/refund from another clone. */
  const colleague = (n: number) => {
    const other = join(app.home, "other");
    if (!existsSync(other)) {
      sh(app.home, "clone", "-q", "-b", "feature/refund", remote, other);
      sh(other, "config", "core.autocrlf", "false");
      sh(other, "config", "user.name", "Other");
      sh(other, "config", "user.email", "other@example.com");
    } else sh(other, "pull", "-q", "--ff-only");
    const at = Number(sh(other, "rev-list", "--count", "HEAD"));
    for (let i = 0; i < n; i++) commit(other, `public-${at + i}.txt`, `public ${i}\n`, `public ${at + i}`);
    sh(other, "push", "-q", "origin", "feature/refund");
    return sh(other, "rev-parse", "HEAD");
  };

  it("compares only this delegation's change, also after a later sync; an old delegation is corrected when read", async () => {
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "review" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    await createSpace(app, { id: "shop", name: "项目 A", kind: "repo", rootPath: root });
    // The local feature/refund is where it was long ago; origin has moved on a lot.
    const stale = sh(root, "rev-parse", "feature/refund");
    const pushed = colleague(12);
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "退款只按未发货行", input: { task: "退款只按未发货的行计算", repos: ["shop"], fromBranches: { shop: "feature/refund" }, reviewTier: "light" } });
      await exec(r.id);
      await sql(app.db, "update runs set status = 'done' where id = ?", r.id);
      const [w] = await worktreesOf(app, r.id);
      expect(w).toMatchObject({ start: stale, diffBase: pushed });
      const out = (await getRun(app, r.id)).output as { diffStat: string; repos: { base?: string }[] };
      expect(out.repos[0].base).toBe(pushed);
      expect(out.diffStat).toContain("1 file changed");
      const [patch] = await codePatches(app, r.id);
      expect(patch.patch).toContain("round = 1");
      expect(patch.patch).not.toContain("public-");
      // Checkpoint 0 (“全部改动”) is the same base; a checkpoint after the round shows only this change.
      expect(await headsAt(app, r.id, await worktreesOf(app, r.id), 0)).toEqual({ shop: pushed });
      await recordCheckpoint(app, r.id, await worktreesOf(app, r.id), r.id, [], "第 1 轮");
      expect((await branchStatus(app, r.id))[0].commits).toHaveLength(1);

      // Origin moves again; the next round merges it in and the comparison follows.
      const again = colleague(3);
      const r2 = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "第 2 轮", input: { task: "继续", repos: ["shop"], fromBranches: { shop: "feature/refund" }, continueFrom: r.id, reviewTier: "light" } });
      await exec(r2.id);
      await sql(app.db, "update runs set status = 'done' where id = ?", r2.id);
      await recordCheckpoint(app, r.id, await worktreesOf(app, r.id), r2.id, [], "第 2 轮");
      expect((await worktreesOf(app, r.id))[0].diffBase).toBe(again);
      const [whole] = await workPatches(app, r.id, await worktreesOf(app, r.id), { userId: "owner", from: 0 });
      expect(whole.patch).toContain("round = 1");
      expect(whole.patch).not.toContain("public-");

      // A delegation from before diffBase: its saved patch went from the stale local commit.
      const old = { ...(await worktreesOf(app, r.id))[0] };
      delete old.diffBase;
      await setRunOutput(app, r.id, { worktrees: [old] });
      const tip = sh(root, "rev-parse", "feature/refund");
      await setRunOutput(app, r2.id, { repos: [{ space: "shop", diffStat: "36 files changed", diffBytes: 1, check: { command: "true", code: 0, output: "", ms: 1, commit: tip } }] });
      writeFileSync(join(app.runsDir, r.id, "patches", "shop.patch"), git(root, ["diff", stale, tip]).stdout);
      expect((await worktreesOf(app, r.id))[0].diffBase).toBe(again);
      const view = await codeDiffView(app, r2.id);
      expect(String(view.output.diffStat)).toContain("1 file changed");
      expect(view.patches[0].patch).not.toContain("public-");
      const detail = (await server.inject({ url: `/api/runs/${r2.id}` })).json() as { run: { output: { diffStat: string } }; patches: { patch: string }[] };
      expect(detail.run.output.diffStat).toContain("1 file changed");
      expect(detail.patches[0].patch).not.toContain("public-");
      // Reading writes nothing back.
      expect(((await getRun(app, r.id)).output.worktrees as WorktreeRef[])[0].diffBase).toBeUndefined();

      // Squashing keeps origin's history under the one commit.
      const squashed = await squashWorkBranch(app, r.id, "shop", "退款只按未发货行");
      expect(sh(root, "rev-parse", `${squashed.head}^`)).toBe(again);
    } finally {
      await server.close();
    }
  });
});
