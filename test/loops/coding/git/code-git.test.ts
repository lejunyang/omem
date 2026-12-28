import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { actCodeGit, readCodeGit } from "../../../../src/loops/coding/branch/code-git.ts";
import { createRun, getRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { git } from "../../../../src/core/git.ts";
import { run as sql } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>, root: string, path: string, remote: string, id: string;
function sh(cwd: string, ...args: string[]) {
  const r = git(cwd, args);
  if (!r.ok) throw new Error(r.stderr);
  return r.stdout.trim();
}
const status = () => readCodeGit(app, id, "shop");
const act = async (action: "commit" | "commit_push" | "push", message = "显示退款状态") =>
  actCodeGit(app, id, { space: "shop", action, message, expected_state: (await status()).state });
beforeEach(async () => {
  app = await testApp();
  root = join(app.home, "repo"); path = join(app.home, "receiving"); remote = join(app.home, "remote.git");
  mkdirSync(root); mkdirSync(remote);
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.name", "Example"); sh(root, "config", "user.email", "example@example.com");
  writeFileSync(join(root, "app.txt"), "before\n");
  sh(root, "add", "."); sh(root, "commit", "-qm", "initial");
  sh(remote, "init", "--bare", "-q");
  sh(root, "remote", "add", "origin", remote);
  sh(root, "worktree", "add", "-q", "-b", "feature/refund", path);
  sh(path, "push", "-q", "origin", "HEAD:refs/heads/feature/refund");
  await createSpace(app, { id: "shop", name: "项目 A", kind: "repo", rootPath: root });
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "显示退款状态", input: { repos: ["shop"] } });
  id = r.id;
  await sql(app.db, "update runs set status='done' where id=?", id);
  await setRunOutput(app, id, { appliedAt: new Date().toISOString(), appliedTo: [{ space: "shop", path, branch: "feature/refund" }] });
  writeFileSync(join(path, "app.txt"), "after\n"); sh(path, "add", "app.txt");
}, 60000);
afterEach(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

// Every test spawns dozens of git processes (slow on Windows under a full run).
describe("Git operations on applied code", { timeout: 60000 }, () => {
  it("commits only the inspected index, keeps later edits, and records the commit without pushing", async () => {
    writeFileSync(join(path, "app.txt"), "later personal edit\n");
    writeFileSync(join(path, "notes.txt"), "not staged\n");
    const preview = await status(), oldRemote = sh(remote, "rev-parse", "refs/heads/feature/refund");
    expect(preview.staged).toBe(1); expect(preview.unstaged).toBe(2); expect(preview.stagedDiff).toContain("+after");
    const result = await act("commit", "退款状态\n\n保留未暂存的修改");
    expect(result.ok).toBe(true); expect(result.pushed).toBe(false);
    expect(sh(path, "show", "HEAD:app.txt")).toBe("after");
    expect(readFileSync(join(path, "app.txt"), "utf8")).toBe("later personal edit\n");
    expect((await status()).unstaged).toBe(2);
    expect(sh(remote, "rev-parse", "refs/heads/feature/refund")).toBe(oldRemote);
    expect(sh(root, "branch", "--show-current")).toBe("main");
    expect((await status()).operations[0].committed).toBe(result.head);
    expect(sh(root, "rev-parse", "refs/heads/feature/refund")).toBe(result.head);
    await expect(act("commit")).rejects.toThrow(/没有已暂存/);
  });

  it("commits and pushes the original branch, including when push.default and mirror would select other refs", async () => {
    sh(root, "config", "push.default", "matching"); sh(root, "config", "remote.origin.mirror", "true");
    const result = await act("commit_push");
    expect(result.ok).toBe(true); expect(result.pushed).toBe(true);
    expect(sh(remote, "rev-parse", "refs/heads/feature/refund")).toBe(result.head);
    expect(git(remote, ["show-ref", "--verify", "refs/heads/main"]).ok).toBe(false);
    expect((await status()).operations).toHaveLength(1);
    expect((await status()).ahead).toBe(0);
  });

  it("keeps the commit on push failure and allows push-only retry without another commit", async () => {
    const hook = join(remote, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho rejected >&2\nexit 1\n"); chmodSync(hook, 0o755);
    const first = await act("commit_push");
    expect(first.ok).toBe(false); expect(first.committed).toBeTruthy(); expect(first.error).toContain("本地提交已完成");
    expect((await status()).staged).toBe(0);
    rmSync(hook);
    const retry = await act("push");
    expect(retry.ok).toBe(true); expect(retry.head).toBe(first.committed); expect(retry.committed).toBeNull();
    expect((await status()).operations).toHaveLength(2);
    expect(sh(remote, "rev-parse", "refs/heads/feature/refund")).toBe(first.committed);
  });

  it("pushes to another branch when asked, and replaces a diverged one only with force and a lease", async () => {
    await act("commit");
    const other = await actCodeGit(app, id, { space: "shop", action: "push", branch: "review/refund", expected_state: (await status()).state });
    expect(other).toMatchObject({ ok: true, pushed: true, to: "review/refund" });
    expect(sh(remote, "rev-parse", "refs/heads/review/refund")).toBe(other.head);
    // The remote branch has a commit the receiving branch does not (as after a rebase here).
    sh(root, "commit", "--allow-empty", "-qm", "elsewhere");
    sh(root, "push", "-q", "origin", "HEAD:refs/heads/feature/refund");
    sh(path, "fetch", "-q", "origin");
    const plain = await act("push");
    expect(plain.ok).toBe(false);
    expect(plain.error).toMatch(/强制推送/);
    const forced = await actCodeGit(app, id, { space: "shop", action: "push", force: true, expected_state: (await status()).state });
    expect(forced).toMatchObject({ ok: true, forced: true });
    expect(sh(remote, "rev-parse", "refs/heads/feature/refund")).toBe(forced.head);
    // A lease on what was last fetched: a newer remote commit (pushed from another clone) is not overwritten.
    const clone = join(app.home, "clone");
    sh(app.home, "clone", "-q", "-b", "feature/refund", remote, clone);
    sh(clone, "config", "user.name", "Other"); sh(clone, "config", "user.email", "other@example.com");
    sh(clone, "commit", "--allow-empty", "-qm", "newer elsewhere");
    sh(clone, "push", "-q", "origin", "feature/refund");
    const newer = sh(remote, "rev-parse", "refs/heads/feature/refund");
    sh(path, "commit", "--allow-empty", "-qm", "local only");
    const stale = await actCodeGit(app, id, { space: "shop", action: "push", force: true, expected_state: (await status()).state });
    expect(stale.ok).toBe(false);
    expect(sh(remote, "rev-parse", "refs/heads/feature/refund")).toBe(newer);
  });

  it("rejects non-fast-forward pushes without replacing remote changes", async () => {
    await act("commit");
    sh(root, "commit", "--allow-empty", "-qm", "remote update");
    sh(root, "push", "-q", "origin", "HEAD:refs/heads/feature/refund");
    const remoteHead = sh(remote, "rev-parse", "refs/heads/feature/refund");
    const result = await act("push");
    expect(result.ok).toBe(false); expect(result.pushed).toBe(false);
    expect(sh(remote, "rev-parse", "refs/heads/feature/refund")).toBe(remoteHead);
  });

  it("rejects stale previews when staged contents, HEAD, or the push destination change", async () => {
    for (const change of [
      () => { writeFileSync(join(path, "app.txt"), "different\n"); sh(path, "add", "app.txt"); },
      () => sh(path, "commit", "-qm", "external commit"),
      () => sh(root, "remote", "set-url", "--push", "origin", join(app.home, "other.git")),
    ]) {
      const preview = await status(); change();
      await expect(actCodeGit(app, id, { space: "shop", action: "push", expected_state: preview.state })).rejects.toThrow(/状态已变化/);
    }
  });

  it("rejects switched branches, foreign directories, missing applications, and unfinished merges", async () => {
    sh(path, "switch", "-qc", "feature/other");
    await expect(status).rejects.toThrow(/切换分支/); sh(path, "switch", "-q", "feature/refund");
    const mergeHead = sh(path, "rev-parse", "--git-path", "MERGE_HEAD");
    writeFileSync(mergeHead, sh(path, "rev-parse", "HEAD") + "\n");
    await expect(act("commit")).rejects.toThrow(/未完成/); rmSync(mergeHead);
    await setRunOutput(app, id, { appliedTo: [{ space: "shop", path: remote, branch: "feature/refund" }] });
    await expect(status).rejects.toThrow(/不属于原仓库/);
    await setRunOutput(app, id, { appliedAt: null }); await expect(status).rejects.toThrow(/请先应用/);
  });

  it("checks push availability before committing and honors failing commit hooks", async () => {
    sh(root, "remote", "remove", "origin");
    const before = (await status()).head;
    await expect(act("commit_push")).rejects.toThrow(/origin/);
    expect((await status()).head).toBe(before);
    const hook = join(root, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho check_failed >&2\nexit 1\n"); chmodSync(hook, 0o755);
    const result = await act("commit");
    expect(result.ok).toBe(false); expect(result.error).toContain("check_failed"); expect((await status()).head).toBe(before); expect((await status()).staged).toBe(1);
  });

  it("serializes concurrent operations and exposes the same history through continuation rounds", async () => {
    const next = await createRun(app, { userId: "owner", kind: "code", spaceId: "shop", title: "下一轮", input: { continueFrom: id } });
    const preview = await status();
    const both = await Promise.allSettled([act("commit"), actCodeGit(app, next.id, { space: "shop", action: "commit", message: "duplicate", expected_state: preview.state })]);
    // Whichever got there first commits; the other is told that it is at it.
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String(both.find((r) => r.status === "rejected")!.reason)).toMatch(/正在提交/);
    const result = both.find((r) => r.status === "fulfilled")!.value;
    expect((await readCodeGit(app, next.id, "shop")).operations[0].head).toBe(result.head);
  });

  it("成员只在自己独立的接收目录查看和提交暂存区，提交权限不含推送", async () => {
    await createUser(app, { id: "alice", name: "小林", email: "lin@example.com" });
    await addMember(app, "shop", "alice", "editor");
    const ctx: ToolContext = { userId: "alice", app, actor: "agent", runId: null, spaceId: "shop", spaces: ["shop"], tools: null };
    const preview = () => callTool(ctx, "code_git_status", { run_id: id, space: "shop" });
    expect((await preview()).isError).toBe(true);
    await sql(app.db, "update runs set user_id='alice',input=? where id=?", JSON.stringify({ repos: ["shop"], executor: "sandbox" }), id);
    expect((await preview()).text).toContain("独立接收");
    const mine = join(app.runsDir, id, "applied", "shop");
    mkdirSync(join(mine, ".."), { recursive: true });
    sh(root, "worktree", "move", path, mine);
    await setRunOutput(app, id, { appliedTo: [{ space: "shop", path: mine, branch: "feature/refund" }] });
    const status = await preview();
    expect(status.isError, status.text).toBe(false);
    expect(JSON.parse(status.text)).not.toHaveProperty("path");
    const act = (action: string) => callTool(ctx, "code_git_action", { run_id: id, space: "shop", action, message: "改进显示", expected_state: JSON.parse(status.text).state });
    expect((await act("commit")).deniedCapability).toBe("coding.commit");
    await sql(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values('alice','coding.commit','space','shop','allow',?,'owner')", new Date().toISOString());
    expect((await act("commit_push")).isError).toBe(true);
    expect((await act("commit")).isError).toBe(false);
    expect(sh(mine, "log", "-1", "--format=%ae")).toBe("lin@example.com");
    expect((await act("commit")).text).toContain("状态已变化");
  });

  it("shares API/tool behavior and enforces owner, scope, and write permissions", async () => {
    const ctx: ToolContext = { userId: "owner", app, actor: "agent", runId: null, spaceId: "shop", spaces: ["shop"], tools: null };
    const args = { run_id: id, space: "shop", action: "commit", message: "工具提交", expected_state: (await status()).state };
    expect((await callTool({ ...ctx, spaces: [] }, "code_git_status", args)).isError).toBe(true);
    expect((await callTool({ ...ctx, writable: [] }, "code_git_action", args)).isError).toBe(true);
    expect((await callTool({ ...ctx, userId: "guest" }, "code_git_action", args)).isError).toBe(true);
    expect((await callTool({ ...ctx, tools: new Set() }, "code_git_action", args)).isError).toBe(true);
    expect((await callTool(ctx, "code_git_status", args)).isError).toBe(false);
    const result = await callTool(ctx, "code_git_action", args);
    expect(result.isError).toBe(false); expect(JSON.parse(result.text).committed).toBeTruthy();
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const response = await server.inject({ method: "GET", url: `/api/runs/${id}/git?space=shop` });
      expect(response.statusCode).toBe(200); expect(response.json().staged).toBe(0);
      const pushed = await server.inject({ method: "POST", url: `/api/runs/${id}/git`, payload: { space: "shop", action: "push", expected_state: response.json().state } });
      expect(pushed.statusCode).toBe(200); expect(pushed.json().pushed).toBe(true);
      await createUser(app, { id: "reader", name: "用户" }); const token = await createApiToken(app, "reader");
      const denied = await server.inject({ method: "GET", url: `/api/runs/${id}/git?space=shop`, headers: { authorization: `Bearer ${token}` } });
      expect(denied.statusCode).toBe(403);
      expect((await getRun(app, id)).output.gitOperations).toHaveLength(2);
    } finally { await server.close(); }
  });
});
