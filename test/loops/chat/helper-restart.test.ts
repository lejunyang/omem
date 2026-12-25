import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { git } from "../../../src/core/git.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createRun, runUser, getRun, markRestarted, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { addTask, updateTask } from "../../../src/loops/coding/tasks/code-tasks.ts";
import { resumeHelper } from "../../../src/loops/coding/code-helpers.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import { detachHostsForShutdown, type HostRow } from "../../../src/kernel/agent/host/hosted.ts";
import { one, run } from "../../../src/core/db.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { forgetToolTokensForTests } from "../../../src/agents/tools.ts";

it("takes back a coding helper in its original workspace, then hands its result to the round", async () => {
  const first = await testApp(), dir = join(first.home, "repo"), go = join(first.home, "go"), prompts = join(first.home, "prompts");
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "app.ts"), "export const value = 1;\n");
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Example", "-c", "user.email=example@example.com", "commit", "-qm", "初始代码"]);
  const base = git(dir, ["rev-parse", "HEAD"]).stdout.trim();
  await createSpace(first, { id: "project-a", name: "项目 A", kind: "repo", rootPath: dir });
  const config = (app: Awaited<ReturnType<typeof testApp>>) => {
    app.config.agents.default = "fake";
    app.config.agents.restartHold = { enabled: true, minutes: 5 };
    app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
      args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "gap", FAKE_GAP_FILE: go, FAKE_PROMPT_LOG: prompts }, idleTimeoutMs: 600_000 })];
  };
  config(first);
  const server = await startServer(first, { port: 0, quiet: true });
  const port = Number(new URL(first.baseUrl).port);
  const parent = await createRun(first, { userId: "owner", kind: "code", spaceId: "project-a", title: "改功能" });
  const helper = await createRun(first, { userId: await runUser(first, parent.id), kind: "agent", spaceId: "project-a", title: "编码助手", parentId: parent.id, input: { helperOf: parent.id, tasks: [1], note: "" } });
  const task = await addTask(first, parent.id, { title: "调整功能", kind: "build" }, "coder");
  await updateTask(first, parent.id, task.seq, { state: "verify", coderRun: helper.id });
  const wt = { space: "project-a", path: dir, branch: "main", base, start: base };
  await setRunOutput(first, parent.id, { worktrees: [wt] });
  await setRunOutput(first, helper.id, { worktrees: [wt], helperContext: { n: 1, heads: { "project-a": base }, worktrees: [wt], repos: ["project-a"], spaces: ["project-a"] } });
  await run(first.db, "update runs set status = 'running' where id in (?,?)", parent.id, helper.id);
  void runRole(first, { role: "coder", stageKey: "helper/coding/0", spaceId: "project-a", spaces: ["project-a"], cwd: dir,
    runId: helper.id, task: "核对实现", persistSession: true }).catch(() => {});
  await expect.poll(() => existsSync(prompts), { timeout: 20_000 }).toBe(true);
  const held = (await one<HostRow>(first.db, "select * from agent_hosts where run_id = ?", helper.id))!;
  detachHostsForShutdown(); await server.close(); forgetToolTokensForTests();
  const next = await testApp(first.home); config(next);
  const nextServer = await startServer(next, { port, quiet: true });
  await markRestarted(next);
  writeFileSync(go, "go");
  try {
    const out = await resumeHelper({ app: next, run: await getRun(next, helper.id), signal: new AbortController().signal, event() {}, output: data => setRunOutput(next, helper.id, data) });
    expect(String(out.answer)).toContain(`"pid":${held.agent_pid}`);
    expect((await getRun(next, helper.id)).status).toBe("done");
    expect(out.worktrees).toEqual([wt]);
    expect(readFileSync(prompts, "utf8").trim().split("\n")).toHaveLength(1);
  } finally { detachHostsForShutdown(); await nextServer.close(); first.db.close(); next.db.close(); }
}, 60_000);
