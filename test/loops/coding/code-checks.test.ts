import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { latestCheck, shell } from "../../../src/loops/coding/code.ts";
import { verifyChecks } from "../../../src/loops/coding/branch/code-overlap.ts";
import type { CodeTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { reviewContext } from "../../../src/loops/coding/review/review-chain.ts";
import { commonGuide } from "../../../src/kernel/agent/run/runner.ts";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { OWNER } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

/** A repository with a base commit and two more, as a delegation's worktree. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), "omem-checks-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "refund.ts"), "export const refund = 0;\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "refund.ts"), "export const refund = 1;\n");
  git("commit", "-qam", "T1\n\nOmem-Task: T1");
  const t1 = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "refund.ts"), "export const refund = 2;\n");
  git("commit", "-qam", "T2\n\nOmem-Task: T2");
  const t2 = git("rev-parse", "HEAD");
  return { dir, base, t1, t2, wt: { space: "shop-api", path: dir, branch: "main", base, start: base, commits: true } };
}

const task = (seq: number, sha: string) => ({ seq, commits: { "shop-api": [sha] } }) as unknown as CodeTask;

describe("the host's checks as the reviewers' evidence", () => {
  it("gives the check command where the change starts", async () => {
    const r = await shell(`node -e "process.stdout.write(process.env.OMEM_BASE)"`, tmpdir(), new AbortController().signal, undefined, { OMEM_BASE: "abc123" });
    expect(r).toMatchObject({ code: 0, output: "abc123" });
  });

  it("does not start a cancelled check and releases its workspace once", async () => {
    let starts = 0, ends = 0;
    const result = await shell("echo unexpected", tmpdir(), AbortSignal.abort(), undefined, {}, {
      start: async () => { starts++; throw new Error("unexpected launch"); },
      end: async () => { ends++; return ""; },
    });
    expect([result.code, starts, ends]).toEqual([-1, 0, 1]);
  });

  it("keeps streamed output and a nonzero exit when receiving the command failed", async () => {
    for (const code of [0, 9]) {
      let live = "";
      const result = await shell("unused", tmpdir(), new AbortController().signal, undefined, {}, {
        start: async (_command, _cwd, _env, _signal, watch) => {
          const { spawn } = await import("node:child_process");
          watch(spawn(process.execPath, ["-e", `process.stdout.write("x".repeat(32000) + "last"); process.exitCode = ${code}`]));
        },
        end: async () => { throw new Error("private-failure"); },
      }, { limit: 30_000, update: output => { live = output; } });
      expect(live).toHaveLength(30_000);
      expect(live.endsWith("last")).toBe(true);
      expect(result.code).toBe(code || 1);
      expect(result.output).toHaveLength(30_000);
      expect(result.output.endsWith("last\n[omem] 命令工作区交接失败。")).toBe(true);
    }
  });

  it("tells a verification whether the host's last check ran on the tasks' commits", async () => {
    const app = await testApp();
    const { dir, t1, t2, wt } = repo();
    try {
      await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
      const r = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款", repos: ["shop-api"], taskMode: true }, userId: OWNER });
      await setRunOutput(app, r.id, { worktrees: [wt] });
      // No check command: only the coder's word.
      expect(await verifyChecks(app, r.id, await getRun(app, r.id), [wt], [task(1, t1)])).toContain("仓库没有设检查命令");
      // A command, but no check since the task's commit.
      const withCommand = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款", repos: ["shop-api"], checkCommand: "npm test", continueFrom: r.id }, userId: OWNER });
      await setRunOutput(app, withCommand.id, { repos: [{ space: "shop-api", diffStat: "", diffBytes: 0, check: { command: "npm test", code: 0, output: "3 passed", ms: 1000, commit: t1 } }] });
      expect((await latestCheck(app, r.id, "shop-api"))?.commit).toBe(t1);
      const later = await verifyChecks(app, r.id, await getRun(app, withCommand.id), [wt], [task(2, t2)]);
      expect(later).toContain("这些项提交以后没有宿主检查记录");
      expect(later).toContain(`编码工作区（依赖和构建产物在这里）：${dir}`);
      // The check ran on a commit that holds the task's: its result goes along.
      const covered = await verifyChecks(app, r.id, await getRun(app, withCommand.id), [wt], [task(1, t1)]);
      expect(covered).toContain(`跑在提交 ${t1.slice(0, 8)}，包含这些项的提交：退出码 0`);
      expect(covered).toContain("3 passed");
    } finally {
      app.db.close();
    }
  });

  it("shows the reviewers which commit the check ran on, and that later commits went unchecked", async () => {
    const app = await testApp();
    const { dir, base, t1, t2, wt } = repo();
    try {
      await createSpace(app, { id: "shop-api", name: "订单服务", kind: "repo", rootPath: dir });
      const r = await createRun(app, { kind: "code", spaceId: "shop-api", title: "退款", input: { task: "退款只按未发货的行计算", repos: ["shop-api"] }, userId: OWNER });
      const check = { command: "npm test", code: 0, output: "Tests: 3 passed", ms: 42_000, base };
      await setRunOutput(app, r.id, { worktrees: [wt], coderSummary: "改了退款", repos: [{ space: "shop-api", diffStat: "", diffBytes: 0, check: { ...check, commit: t2 } }] });
      const same = (await reviewContext(app, r.id)).brief;
      expect(same).toContain(`跑在提交 ${t2.slice(0, 8)}，就是这次看的代码`);
      expect(same).toContain(`改动从 ${base.slice(0, 8)} 起（命令里的 OMEM_BASE）`);
      expect(same).toContain("用时 42 秒");
      expect(same).toContain("Tests: 3 passed");
      await setRunOutput(app, r.id, { repos: [{ space: "shop-api", diffStat: "", diffBytes: 0, check: { ...check, commit: t1 } }] });
      expect((await reviewContext(app, r.id)).brief).toContain(`跑在提交 ${t1.slice(0, 8)}；这次看的是 ${t2.slice(0, 8)}，两者之间的改动没有经过检查`);
      await setRunOutput(app, r.id, { repos: [{ space: "shop-api", diffStat: "", diffBytes: 0, check: null }] });
      expect((await reviewContext(app, r.id)).brief).toContain("仓库没有设检查命令：宿主没有替这次改动跑检查");
    } finally {
      app.db.close();
    }
  });

  it("tells reviewers, not the coder, how to judge the check instead of running the suite again", async () => {
    expect(await commonGuide(new Set(["submit_review"]))).toContain("## 评审时的测试和检查结果");
    expect(await commonGuide(new Set(["verify_tasks"]))).toContain("不要再跑整套测试");
    expect(await commonGuide(new Set(["finish_task", "plan_tasks"]))).not.toContain("评审时的测试和检查结果");
  });
});
