import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../../../../src/core/db.ts";
import { git } from "../../../../src/core/git.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createRun, getRun, queueReason, ResumeRunAt, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { requireCheckEvidence } from "../../../../src/loops/coding/checks/code-check-state.ts";
import { assertStageCoverage, runStageChecks } from "../../../../src/loops/coding/checks/code-check-plan.ts";
import { queueRecheck } from "../../../../src/loops/coding/checks/recheck.ts";
import { requireRecheckIdle } from "../../../../src/loops/coding/checks/recheck-guard.ts";
import { EnvironmentBlocked, environmentIssue } from "../../../../src/loops/coding/environment/issues.ts";
import { environmentAction, requestSchema } from "../../../../src/loops/coding/environment/operations.ts";
import { withEnvironmentWait } from "../../../../src/loops/coding/environment/wait.ts";
import { addTask, listTasks } from "../../../../src/loops/coding/tasks/code-tasks.ts";
import { testApp } from "../../../helpers.ts";
import { work } from "../code-loop-fixture.ts";

let app: Awaited<ReturnType<typeof testApp>>, repo: string, id: string, head: string;
const space = "project-a", signal = new AbortController().signal;
const checkCommand = "git diff --check && test ! -f .blocked";
function sh(...args: string[]) {
  const result = git(repo, args);
  if (!result.ok) throw new Error(result.stderr);
  return result.stdout.trim();
}
beforeEach(async () => {
  app = await testApp();
  repo = join(app.home, "example");
  mkdirSync(repo);
  sh("init", "-qb", "work");
  sh("config", "user.name", "Example");
  sh("config", "user.email", "example@example.com");
  writeFileSync(join(repo, ".gitignore"), ".blocked\n");
  sh("add", ".");
  sh("commit", "-qm", "init");
  head = sh("rev-parse", "HEAD");
  await createSpace(app, { id: space, name: "项目甲", kind: "repo", rootPath: repo });
  await updateSpace(app, space, { settings: { checkCommand } });
  id = (await createRun(app, { userId: "owner", kind: "code", spaceId: space, title: "调整报表", input: { taskMode: true, repos: [space] } })).id;
  await setRunOutput(app, id, { worktrees: [{ path: repo, space, base: head, branch: "work", commits: true }], repos: [{ space, check: null }], verdict: "changes_requested", coderSummary: "已编码" });
  await run(app.db, "update runs set status='done' where id=?", id);
});
afterEach(async () => {
  await app.events.emit("close");
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

it("强制检查走实命令，同一提交后来的失败撤回旧通过，不改评审、不挪修改项、不重复排队", async () => {
  await addTask(app, id, { title: "调整报表", kind: "build" }, "owner");
  const tasks = await listTasks(app, id);
  const first = await queueRecheck(app, id, "owner");
  await expect(queueRecheck(app, id, "owner")).rejects.toThrow("已有检查");
  await expect(requireRecheckIdle(app, id)).rejects.toThrow("正在重新检查");
  expect(await work(app, first.id)).toMatchObject({ passed: true });
  await assertStageCoverage(app, await getRun(app, id));
  writeFileSync(join(repo, ".blocked"), "1");
  const next = await queueRecheck(app, id, "owner", { spaces: [space] });
  expect(await work(app, next.id)).toMatchObject({ passed: false });
  await expect(requireCheckEvidence(app, id, space, checkCommand, head)).rejects.toThrow("重新检查");
  expect(await runStageChecks(app, await getRun(app, id), [], signal, vi.fn())).toBe(false);
  expect((await getRun(app, id)).output).toMatchObject({ verdict: "changes_requested", coderSummary: "已编码" });
  expect(await listTasks(app, id)).toEqual(tasks);
  expect(await environmentAction(app, "owner", id, { action: "status" })).toMatchObject({ canCheck: true, check: { passed: false, results: [{ space, head, passed: false }] } });
  rmSync(join(repo, ".blocked"));
  const repair = await queueRecheck(app, id, "owner", { repair: true });
  expect(await work(app, repair.id)).toMatchObject({ passed: true });
  await requireCheckEvidence(app, id, space, checkCommand, head);
});

it("只查原交办原仓库，命令、分支和受跟踪文件有变化时拒绝记通过", async () => {
  expect(requestSchema.safeParse({ action: "check", command: "echo ok" }).success).toBe(false);
  await createUser(app, { id: "member", name: "小林" });
  await addMember(app, space, "member", "editor");
  await expect(queueRecheck(app, id, "member")).rejects.toThrow("自己发起");
  await expect(queueRecheck(app, id, "owner", { spaces: ["another"] })).rejects.toThrow("请选择");
  const first = await queueRecheck(app, id, "owner");
  await updateSpace(app, space, { settings: { checkCommand: "git status" } });
  await expect(work(app, first.id)).rejects.toThrow("已变化");
  await run(app.db, "update runs set status='failed' where id=?", first.id);
  const second = await queueRecheck(app, id, "owner");
  writeFileSync(join(repo, ".gitignore"), "other\n");
  await expect(queueRecheck(app, id, "owner")).rejects.toThrow("未提交");
  sh("commit", "-qam", "更新忽略项");
  await expect(work(app, second.id)).rejects.toThrow("已变化");
  expect((await getRun(app, id)).output.repositoryCheckEvidence).toBeUndefined();
});

it("命令中途改动工作区时中断，旧的检查结果不能用来推送", async () => {
  const command = "if test -e .blocked; then echo changed >> .gitignore; fi";
  await updateSpace(app, space, { settings: { checkCommand: command } });
  const initial = await queueRecheck(app, id, "owner");
  expect(await work(app, initial.id)).toMatchObject({ passed: true });
  writeFileSync(join(repo, ".blocked"), "1");
  const again = await queueRecheck(app, id, "owner");
  await expect(work(app, again.id)).rejects.toThrow("未提交");
  await expect(requireCheckEvidence(app, id, space, command, head)).rejects.toThrow("重新检查");
});

it("下载只退避两次，原运行不占工作线程，手动恢复只入队一次", async () => {
  for (let count = 1; count <= 3; count++) {
    await run(app.db, "update runs set status='running' where id=?", id);
    const current = await getRun(app, id);
    const error = await withEnvironmentWait({ app, run: current, signal, event: vi.fn(), output: data => setRunOutput(app, id, data) },
      async () => { throw new EnvironmentBlocked(space, "check", { reason: "download", message: "下载超时" }); }).catch(e => e);
    expect(error).toBeInstanceOf(ResumeRunAt);
    expect(new Date(error.at).getUTCFullYear() === 2099).toBe(count === 3);
    await run(app.db, "update runs set status='queued',not_before=? where id=?", error.at, id);
    expect((await getRun(app, id)).output.environmentWait).toMatchObject({ attempts: count, phase: "check" });
  }
  expect(await queueReason(app, await getRun(app, id))).toContain("下载超时");
  const resume = () => environmentAction(app, "owner", id, { action: "repair" });
  expect(await resume()).toMatchObject({ runId: id, text: expect.stringContaining("已安排") });
  expect(await resume()).toMatchObject({ runId: id, text: expect.stringContaining("已在恢复") });
  expect((await getRun(app, id)).output.environmentWait).toMatchObject({ repair: true });
  expect(await withEnvironmentWait({ app, run: await getRun(app, id), signal, event: vi.fn(), output: data => setRunOutput(app, id, data) }, async () => 1)).toBe(1);
  expect((await getRun(app, id)).output.environmentWait).toBeNull();
});

it("只把有明确依据的错误归为环境问题，命令成功或普通断言失败不触发", () => {
  expect(environmentIssue("osdk: go@1.25.2 is not installed", 1)).toMatchObject({ reason: "sdk", tool: "go", version: "1.25.2" });
  expect(environmentIssue("/bin/sh: 1: tool-a: not found", 127)?.reason).toBe("program");
  expect(environmentIssue("bash: line 1: tool-a: command not found", 1)?.tool).toBe("tool-a");
  expect(environmentIssue("fatal: cannot open .git/index.lock: Read-only file system", 1)?.reason).toBe("sandbox");
  expect(environmentIssue("npm error code E401", 1)?.reason).toBe("login");
  expect(environmentIssue("npm error code ECONNRESET", 1)?.reason).toBe("download");
  expect(environmentIssue("expected 401 Unauthorized, got 403 Forbidden", 1)).toBeUndefined();
  expect(environmentIssue("foo: not found", 1)).toBeUndefined();
  expect(environmentIssue("osdk: go@1.25 is not installed", 0)).toBeUndefined();
});
