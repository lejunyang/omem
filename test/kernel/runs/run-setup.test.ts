import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { listIncidents } from "../../../src/kernel/base/diagnostics/incidents.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { runRole } from "../../../src/kernel/agent/run/runner.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, run } from "../../../src/core/db.ts";
import { applyVerdicts, healthReport, judgeRunSetup } from "../../../src/kernel/base/diagnostics/health.ts";
import { NO_BACKEND_BAD, recentSetupFaults, RunSetupError, runSetupFault } from "../../../src/kernel/runs/run-setup.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { app.db.close(); });

const NOW = Date.parse("2026-12-05T09:00:00Z");
const notes = () => all<{ title: string; body: string; user_id: string }>(app.db, "select title, body, user_id from notifications order by at");

it("a run that lacks a tool it must hold is told to the owner the first time, with the task's name", async () => {
  const r = await createRun(app, { userId: "owner", kind: "distill", spaceId: "personal", title: "沉淀查法（10 条提名）", input: {} });
  const error = await runSetupFault(app, "missing-tools", "本次运行缺少必需工具：settle_wiki_question", { runId: r.id, role: "wiki-writer", kind: "distill" });
  expect(error).toBeInstanceOf(RunSetupError);
  expect(error.fault).toBe("missing-tools");
  const v = await judgeRunSetup(app);
  expect(v.bad).toBe(true);
  expect(v.body).toContain("「沉淀查法（10 条提名）」（角色 wiki-writer）最近一天有 1 次还没开始就失败：本次运行缺少必需工具：settle_wiki_question");
  expect(v.body).toContain("重试没有用");
  // The minute check: one notification however often it looks, to the owner only.
  await applyVerdicts(app, [v], 30, { repeatDaily: true });
  await applyVerdicts(app, [await judgeRunSetup(app)], 30, { repeatDaily: true });
  expect(await notes()).toHaveLength(1);
  expect((await notes())[0]).toMatchObject({ title: "任务还没开始就失败（omem 的配置问题）", user_id: "owner" });
  expect((await healthReport(app)).alerts).toContainEqual(expect.objectContaining({ kind: "run-setup" }));
});

it("the day after, an old failure is not told again; a new one is", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2026, 11, 5, 23, 50));
    const fault = () => runSetupFault(app, "missing-tools", "本次运行缺少必需工具：settle_wiki_question", { role: "wiki-writer", kind: "distill" });
    await fault();
    await applyVerdicts(app, [await judgeRunSetup(app)], 30, { repeatDaily: true });
    vi.setSystemTime(new Date(2026, 11, 6, 0, 1));
    const verdict = await judgeRunSetup(app);
    expect(verdict.bad).toBe(true);
    await applyVerdicts(app, [verdict], 30, { repeatDaily: true });
    expect(await notes()).toHaveLength(1);
    vi.setSystemTime(new Date(2026, 11, 6, 9, 0));
    await fault();
    await applyVerdicts(app, [await judgeRunSetup(app)], 30, { repeatDaily: true });
    expect(await notes()).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});

it("收回个人空间查看权限后，旧的服务告警和故障汇总也不再带出任务标题", async () => {
  const userId = (await createUser(app, { id: "reader", name: "小林" })).id;
  const r = await createRun(app, { userId, kind: "distill", spaceId: personalSpaceId(userId), title: "成员整理任务" });
  await runSetupFault(app, "missing-tools", "成员任务缺工具", { role: "wiki-writer", runId: r.id, kind: r.kind });
  await applyVerdicts(app, [await judgeRunSetup(app)], 30, { repeatDaily: true });
  expect(JSON.stringify((await healthReport(app)).alerts)).toContain(r.title);
  app.config.members.ownerSeesPersonal = false;
  expect(await recentSetupFaults(app)).toEqual([]);
  expect((await judgeRunSetup(app)).bad).toBe(false);
  expect(JSON.stringify((await healthReport(app)).alerts)).not.toContain(r.title);
  expect(JSON.stringify(await listIncidents(app, { limit: 10 }, "owner"))).not.toContain(r.title);
});

it("the same fault of the same role and kind is one group; a day without it and the verdict is fine", async () => {
  for (let i = 0; i < 2; i++) await runSetupFault(app, "missing-tools", "本次运行缺少必需工具：settle_wiki_question", { role: "wiki-writer", kind: "distill" });
  await runSetupFault(app, "missing-tools", "本次运行缺少必需工具：submit_plan", { role: "wiki-planner", kind: "distill" });
  const groups = await recentSetupFaults(app);
  expect(groups).toHaveLength(2);
  expect(groups.find((g) => g.role === "wiki-writer")).toMatchObject({ n: 2, fault: "missing-tools", kind: "distill" });
  await run(app.db, "update incidents set last_at = ?", new Date(NOW - 25 * 3600_000).toISOString());
  expect(await recentSetupFaults(app, NOW)).toEqual([]);
  expect((await judgeRunSetup(app, NOW)).bad).toBe(false);
});

it("no AI able to take a run has to recur before the owner hears of it", async () => {
  const at = { role: "wiki-writer", kind: "wiki-write" };
  for (let i = 1; i < NO_BACKEND_BAD; i++) await runSetupFault(app, "no-backend", "范围内没有可用后端", at);
  expect((await judgeRunSetup(app)).bad).toBe(false);
  await runSetupFault(app, "no-backend", "范围内没有可用后端", at);
  const v = await judgeRunSetup(app);
  expect(v.bad).toBe(true);
  expect(v.body).toContain(`最近一天有 ${NO_BACKEND_BAD} 次还没开始就失败：范围内没有可用后端`);
  expect(v.body).toContain("放宽这类任务的 AI 规则");
  expect(v.body).not.toContain("重试没有用");
});

it("the runner records it when a run is asked to hold a tool it was not given", async () => {
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
  app.config.agents.default = "strong";
  const r = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "personal", title: "写一页", input: {} });
  await expect(runRole(app, { role: "wiki-writer", spaceId: "personal", task: "写", runId: r.id, requiredTools: ["remember"] }))
    .rejects.toThrow("本次运行缺少必需工具：remember");
  expect(await recentSetupFaults(app)).toEqual([expect.objectContaining({ fault: "missing-tools", role: "wiki-writer", kind: "wiki-write", runId: r.id, title: "写一页" })]);
});
