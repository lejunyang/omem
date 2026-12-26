import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cleanStaleRunGit, closeRunGit, importRunGit, openRunGit } from "../../../../src/kernel/agent/git/run-git.ts";
import { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { runEvents, createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { commit, git, gitFixture, hasGit } from "./run-git-helpers.ts";

it.skipIf(!hasGit)("isolates refs, enforces the hook and imports only clean fast-forwards", async () => {
  const { app, id, workspace, base } = await gitFixture();
  try {
    const exchange = await openRunGit(app, id);
    expect(await openRunGit(app, id)).toBe(exchange);
    expect(git(exchange.path, ["for-each-ref", "--format=%(refname)"]).split("\n").sort()).toEqual(["refs/heads/feat/task", "refs/heads/omem-exchange-base"]);
    expect(git(exchange.path, ["config", "receive.maxInputSize"])).toBe(String(50 * 1024 * 1024));
    expect(() => git(exchange.path, ["config", "--get-regexp", "remote\\."])).toThrow();
    const clone = join(app.home, "clone");
    git(app.home, ["clone", "-q", exchange.path, clone]);
    const push = (args: string[]) => git(clone, ["push", "origin", ...args]);
    const accepted = commit(clone);
    push(["HEAD:feat/task"]);
    await importRunGit(app, exchange);
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(accepted);
    expect(JSON.stringify(await runEvents(app, id))).toContain("云端推回 1 个提交");
    expect(() => push(["HEAD:other"])).toThrow();
    expect(() => push(["HEAD:omem-exchange-base"])).toThrow();
    expect(() => push(["HEAD:refs/tags/new"])).toThrow();
    expect(() => push([":feat/task"])).toThrow();
    git(clone, ["reset", "--hard", base]);
    expect(() => push(["--force", "HEAD:feat/task"])).toThrow();
    git(clone, ["reset", "--hard", accepted]);
    commit(clone, "功能\n\nCo-authored-by: Example <example@example.com>");
    expect(() => push(["HEAD:feat/task"])).toThrow(/Co-authored-by|Command failed/);
    git(clone, ["reset", "--hard", accepted]);
    mkdirSync(join(clone, ".review-tmp"));
    commit(clone, "临时文件", ".review-tmp/review.txt");
    git(clone, ["rm", ".review-tmp/review.txt"]);
    commit(clone, "删临时文件");
    expect(() => push(["HEAD:feat/task"])).toThrow(/review-tmp/);
    git(clone, ["reset", "--hard", accepted]);
    const later = commit(clone, "后续内容");
    push(["HEAD:feat/task"]);
    writeFileSync(join(workspace, "feature.txt"), "本机未提交");
    await importRunGit(app, exchange);
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(accepted);
    expect(JSON.stringify(await runEvents(app, id))).toContain("未提交的改动");
    git(workspace, ["reset", "--hard", accepted]);
    commit(workspace, "本机分叉", "local.txt");
    const local = git(workspace, ["rev-parse", "HEAD"]);
    await importRunGit(app, exchange);
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(local);
    expect(JSON.stringify(await runEvents(app, id))).toContain("不能快进");
    git(workspace, ["checkout", "--detach", accepted]);
    await importRunGit(app, exchange);
    expect(git(workspace, ["rev-parse", "HEAD"])).toBe(later);
    await closeRunGit(app, id);
    expect(existsSync(exchange.path)).toBe(false);
  } finally { await closeRunGit(app, id); app.db.close(); }
}, 60_000);

it.skipIf(!hasGit)("applies the configured limit and cleans only exchanges older than one day", async () => {
  const { app, id } = await gitFixture();
  try {
    app.config.agents.cloudTools.gitMaxInputMB = 1;
    const exchange = await openRunGit(app, id);
    expect(git(exchange.path, ["config", "receive.maxInputSize"])).toBe("1048576");
    const stale = join(app.home, "git-exchange", "old.git");
    await mkdir(stale);
    const at = new Date(Date.now() - 86400_001);
    await utimes(stale, at, at);
    await cleanStaleRunGit(app);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(exchange.path)).toBe(true);
  } finally { await closeRunGit(app, id); app.db.close(); }
}, 60_000);

it.skipIf(!hasGit)("removes an interrupted probe exchange on startup without resuming it", async () => {
  const { app } = await gitFixture();
  const probe = await createRun(app, { userId: "owner", kind: "probe", title: "Git 往返探测" });
  await run(app.db, "update runs set status='running' where id=?", probe.id);
  const exchange = await openRunGit(app, probe.id, { probe: true });
  const restarted = await App.open(app.home);
  Object.assign(restarted.config, app.config);
  try {
    await cleanStaleRunGit(restarted);
    expect(existsSync(exchange.path)).toBe(false);
    expect(existsSync(exchange.workspace)).toBe(false);
    expect(await getRun(restarted, probe.id)).toMatchObject({ status: "failed", error: "重启中断 Git 探测，请重新探测" });
  } finally { await closeRunGit(app, probe.id); restarted.db.close(); app.db.close(); }
}, 60000);
