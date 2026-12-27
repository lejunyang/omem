import { servers, owner, fixture, planned, setup, select, terminal, result, summary, ctx } from "./study-round-fixture.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createWriteStream, readdirSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { describe, expect, it, vi } from "vitest";
import { sqliteOnly } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { now } from "../../../src/core/util.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { answerAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun, getRun, trackAbort, __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { artifactInbox, listArtifacts } from "../../../src/kernel/agent/run/artifacts.ts";
import { seedBuiltinSkills } from "../../../src/kernel/agent/prompt/specs.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { advance, flowReminders, flowView, ownerAction, reopenStage, startFlow, startRound, stopFlow } from "../../../src/loops/flows/engine.ts";
import { getStage, itemFlow, stageLog } from "../../../src/loops/flows/store.ts";
import { closeDirection, confirmDirection, direction, directions, findings, idleRounds, recordFinding, saveProposals, trial, trials, reconcile, type Trial } from "../../../src/loops/studies/store.ts";
import { coverage, capabilitiesPath, planningMaterials } from "../../../src/loops/studies/materials.ts";
import { proposeDirections, readLedger, reportTrial, studyView } from "../../../src/loops/studies/service.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { cleanupFetched, mergeLibrary, snapshotStream, type Fetched } from "../../../src/kernel/peers/pull.ts";
import { appendToSource } from "../../../src/context/sources/store.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { putScope, scopeView } from "../../../src/loops/studies/scope.ts";

describe("试验运行与预算", () => {
  it("一次只跑一个；自己的运行交结果，不带其他试验结果", async () => {
    const f = await setup(); await select(f);
    expect((await trials(f.app, f.item.id)).map((t) => t.state)).toEqual(["running", "queued", "queued"]);
    const first = (await f.s("try")).control.runId!;
    await Promise.all([advance(f.app, f.item.id), advance(f.app, f.item.id)]);
    expect(await all(f.app.db, "select id from runs where kind='study-trial'")).toHaveLength(1);
    const denied = await callTool(ctx(f, (await f.by()).runId), "trial_report", { trial: (await f.s("try")).control.trialId, result: "passed", summary: "伪造" }); expect(denied.isError).toBe(true);
    await result(f); expect((await trials(f.app, f.item.id)).map((t) => t.state)).toEqual(["reported", "running", "queued"]);
    expect((await getRun(f.app, (await f.s("try")).control.runId!)).input.task).not.toContain("关键输出可复现"); expect((await f.s("try")).control.runId).not.toBe(first);
    await result(f, "failed"); await result(f, "blocked"); expect((await f.s("try")).state).toBe("done"); expect((await f.s("try")).note).toContain("通过 1 个"); expect((await directions(f.app, f.item.id))[0].state).toBe("active");
  });
  it("没有方向时直接完成，无模型运行", async () => {
    const app = await fixture(), item = await upsertItem(app, undefined, { title: "无方向", spaceId: "personal" }, "user");
    await saveFlow(app, JSON.stringify({ id: "empty", name: "无试验", stages: [{ id: "try", name: "试验", by: { object: "trials" } }] }), "user"); await startFlow(app, item.id, "empty", owner);
    expect((await getStage(app, item.id, "try")).state).toBe("done"); expect((await stageLog(app, item.id)).some((l) => l.note === "没有要做的试验")).toBe(true); expect(await all(app.db, "select id from runs")).toEqual([]);
  });
  it("没交结果记 unclear，正常完成不升档也不卡住", async () => {
    const f = await setup(); await select(f, 1); await terminal(f);
    expect((await trials(f.app, f.item.id))[0]).toMatchObject({ state: "reported", result: "unclear", summary: "运行结束了，没有交结果" }); expect((await f.s("try")).state).toBe("done");
  });
  it("没交结果升档同一试验一次，每轮升档上限有效", async () => {
    const f = await setup({ ai: "cheap", escalate: { to: "strong", max: 1 } }); await select(f, 2);
    const id = (await f.s("try")).control.trialId; await terminal(f);
    expect((await f.s("try")).control).toMatchObject({ trialId: id, trialEscalated: true, escalations: 1 }); expect((await trial(f.app, id!)).attempts).toBe(2);
    expect((await getRun(f.app, (await f.s("try")).by!)).input.task).toContain("上一次的摘要或错误");
    await terminal(f); expect((await trial(f.app, id!)).result).toBe("unclear"); await terminal(f);
    expect(await all(f.app.db, "select id from runs where kind='study-trial'")).toHaveLength(3); expect((await f.s("try")).state).toBe("done");
  });
  it("unclear + unsure 重做一次，已提交结果不被宿主误判未交", async () => {
    const f = await setup({ ai: "cheap", escalate: { to: "strong", max: 5 } }); await select(f, 1);
    const id = (await f.s("try")).control.trialId!; await result(f, "unclear", true); expect((await trial(f.app, id)).attempts).toBe(2);
    await result(f, "unclear", true); expect((await trial(f.app, id)).attempts).toBe(2); expect((await f.s("try")).state).toBe("done"); expect((await f.s("try")).control.escalations).toBe(1);
  });
  it("后端失败只重试一次，再失败记 blocked", async () => {
    const f = await setup({ ai: "cheap", escalate: { to: "strong", max: 5 } }); await select(f, 1);
    const id = (await f.s("try")).control.trialId!; await terminal(f, "failed", "后端断开"); expect((await trial(f.app, id)).attempts).toBe(2);
    await terminal(f, "failed", "后端仍不可用"); expect(await trial(f.app, id)).toMatchObject({ result: "blocked", summary: "后端仍不可用", attempts: 2 }); expect((await f.s("try")).state).toBe("done");
  });
  it("试验数到上限完成本轮，下一轮跳过定方向并继续队列", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 3); await result(f);
    expect(await f.s("try")).toMatchObject({ state: "done", note: expect.stringContaining("到了这一轮的预算，还剩 2 个留到下一轮") }); await summary(f);
    const before = (await all(f.app.db, "select id from runs where kind='flow-stage'")).length;
    await startRound(f.app, f.item.id, owner); expect(await f.s("plan")).toMatchObject({ state: "skipped", note: "继续「逐项核验命令」：还剩 2 个试验" }); expect((await trials(f.app, f.item.id)).filter((t) => t.state === "running")).toHaveLength(1);
    expect(await all(f.app.db, "select id from runs where kind='flow-stage'")).toHaveLength(before);
    const [carried] = await directions(f.app, f.item.id);
    const [section] = (await readLedger(f.app, { item: f.item.id }, null)).split("\n\n## 试验", 1);
    expect(section).toContain(`${carried.id} 第 1 轮（active）${carried.goal}`);
    expect(section).toContain("未完成 2");
  });
  it("分钟累计用满完成，不把剩下的标成 skipped", async () => {
    const f = await setup({ budget: { minutes: 1 } }); await select(f, 3);
    const id = (await f.s("try")).control.runId!;
    const controller = new AbortController(), untrack = trackAbort(id, controller);
    await run(f.app.db, "update runs set status='running',started_at=? where id=?", new Date(Date.now() - 120000).toISOString(), id);
    await flowReminders(f.app); expect((await f.s("try")).state).toBe("done"); expect((await f.s("try")).control.usedMinutes).toBeGreaterThanOrEqual(1); expect((await trials(f.app, f.item.id)).filter((t) => t.state === "queued")).toHaveLength(2); expect(controller.signal.aborted).toBe(true); untrack();
  });
  it("分钟按多次运行累计，排队不计；重试也受分钟预算约束", async () => {
    const f = await setup({ budget: { minutes: 1 }, ai: "cheap", escalate: { to: "strong", max: 2 } }); await select(f, 2);
    const r = (await f.s("try")).control.runId!; await run(f.app.db, "update runs set started_at=?,finished_at=?,status='done' where id=?", new Date(Date.now() - 61000).toISOString(), now(), r);
    await advance(f.app, f.item.id); expect((await f.s("try")).state).toBe("done"); expect((await trials(f.app, f.item.id)).filter((t) => t.state === "queued")).toHaveLength(1); expect((await trials(f.app, f.item.id))[0].result).toBe("unclear");
  });
  it("窗口外不开下一个，正在运行的让它做完", async () => {
    const f = await setup(); await select(f, 2);
    const raw = (await itemFlow(f.app, f.item.id))!; raw.definition.stages[1].window = "01:00-02:00"; await run(f.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(raw.definition), f.item.id);
    const at = new Date("2026-12-01T03:00:00Z"); f.app.config.timezone = "UTC";
    await flowReminders(f.app, at); expect((await getRun(f.app, (await f.s("try")).by!)).status).toBe("queued");
    const id = (await f.s("try")).by!; await run(f.app.db, "update runs set status='done',finished_at=? where id=?", now(), id);
    await flowReminders(f.app, at); expect((await trials(f.app, f.item.id)).filter((t) => t.state === "queued")).toHaveLength(1); expect((await f.s("try")).waitingOn).toBe("time");
    await flowReminders(f.app, new Date("2026-12-02T01:30:00Z")); expect((await trials(f.app, f.item.id)).filter((t) => t.state === "running")).toHaveLength(1);
  });
  it("停止流程取消当前试验，队列保留且旧运行不能再交", async () => {
    const f = await setup(); await select(f, 2); const id = (await f.s("try")).by!, t = (await f.s("try")).control.trialId!;
    await stopFlow(f.app, f.item.id, "owner"); expect((await getRun(f.app, id)).status).toBe("cancelled"); expect((await trials(f.app, f.item.id)).map((t) => t.state)).toEqual(["queued", "queued"]);
    await expect(reportTrial(f.app, { trial: t, result: "passed", summary: "迟到的结果" }, { actor: "assistant", runId: id, userId: "owner" })).rejects.toThrow();
  });
  it("运行结束事件接着排下一个，不另起轮询器", async () => {
    const f = await setup(); await select(f, 2); const id = (await f.s("try")).by!;
    await run(f.app.db, "update runs set status='done',finished_at=? where id=?", now(), id);
    await f.app.emit({ type: "run", runId: id, status: "done" });
    await vi.waitFor(async () => expect((await f.s("try")).by).not.toBe(id));
    expect((await trials(f.app, f.item.id)).map((t) => t.state)).toEqual(["reported", "running"]);
  });
  it("重开试验阶段或本人手动跳过时，取消旧运行并把未做的保留在队列", async () => {
    const f = await setup(); await select(f, 2); const old = (await f.s("try")).by!;
    await reopenStage(f.app, f.item.id, "try", "换一个测试环境", [], owner);
    expect((await getRun(f.app, old)).status).toBe("cancelled"); expect((await trials(f.app, f.item.id)).map((t) => t.state)).toEqual(["running", "queued"]); expect((await f.s("try")).by).not.toBe(old);
    const current = (await f.s("try")).by!; await ownerAction(f.app, f.item.id, "try", "skip", "本轮先停下", "owner");
    expect((await getRun(f.app, current)).status).toBe("cancelled"); expect((await trials(f.app, f.item.id)).every((t) => t.state === "queued")).toBe(true);
  });
  it("零个试验预算直接完成并保留队列", async () => {
    const f = await setup({ budget: { trials: 0 } }); await select(f, 2);
    expect((await f.s("try")).state).toBe("done"); expect((await f.s("try")).note).toBe("做了 0 个；到了这一轮的预算，还剩 2 个留到下一轮"); expect((await trials(f.app, f.item.id)).every((t) => t.state === "queued")).toBe(true);
  });
  it("额度等待不换后端，恢复后继续同一试验", async () => {
    const f = await setup({ ai: { profile: "study-ai", model: "sample" } });
    const profile = agentProfileSchema.parse({ id: "study-ai", transport: "acp", command: "node", model: "sample" });
    f.app.config.agents.profiles.push(profile);
    await select(f, 1); const id = (await f.s("try")).by!;
    const { markOutOfQuota } = await import("../../../src/kernel/agent/backends/capacity.ts");
    await markOutOfQuota(f.app, profile, "usage limit; try again tomorrow");
    await terminal(f, "failed", "额度用完"); expect((await f.s("try")).waitingOn).toBe("time"); expect((await trials(f.app, f.item.id))[0].state).toBe("queued");
    expect(await all(f.app.db, "select id from runs where kind='study-trial'")).toHaveLength(1); expect((await getRun(f.app, id)).input.execution).toMatchObject({ profile: "study-ai" });
    await flowReminders(f.app, new Date(Date.parse((await f.s("try")).control.waitUntil!) + 1));
    expect((await f.s("try")).by).not.toBe(id); expect((await getRun(f.app, (await f.s("try")).by!)).input.execution).toMatchObject({ profile: "study-ai", model: "sample" });
  });
  it("worker 真正执行前重查窗口；带阶段 AI、技能、试验交结果工具和产物目录", async () => {
    const f = await setup({ by: { object: "trials", agent: "assistant", skill: "study-trial" }, ai: "cheap" });
    seedBuiltinSkills(f.app, resolve("."));
    f.app.config.agents.profiles.push(agentProfileSchema.parse({ id: "trial-ai", command: "node", transport: "acp", model: "small" }));
    f.app.config.agents.tiers.cheap = { profile: "trial-ai", model: "small", effort: "low" };
    await select(f, 1); const old = await getRun(f.app, (await f.s("try")).by!);
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
      expect(input.execution).toMatchObject({ profile: "trial-ai", model: "small", source: "flow" });
      expect(input.addTools).toEqual(["trial_report", "attach_artifact"]); expect(input.artifacts).toBe(true);
      for (const t of ["record_finding", "revise_study_finding", "close_direction"]) expect(input.denyTools).toContain(t);
      expect(input.task).toContain("# 做一个试验"); expect(input.task).toContain("仅用测试样本");
      const report = await callTool(ctx(f, input.runId!), "trial_report", { trial: (await f.s("try")).control.trialId, result: "passed", summary: "假运行已按步骤检查" });
      expect(report.isError).toBe(false);
      return { text: "已交", profileId: "trial-ai", ai: { profile: "trial-ai" } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get("study-trial")!({ app: f.app, run: old, signal: new AbortController().signal, event() {}, output() {} });
    expect(fake).toHaveBeenCalledOnce(); expect((await trials(f.app, f.item.id))[0].result).toBe("passed"); await terminal(f); expect((await f.s("try")).state).toBe("done");
  });
  it("分钟用满的同时遇到额度错误仍完成本轮，不停在等待额度", async () => {
    const f = await setup({ ai: { profile: "study-ai", model: "sample" }, budget: { minutes: 1 } });
    const profile = agentProfileSchema.parse({ id: "study-ai", transport: "acp", command: "node", model: "sample" }); f.app.config.agents.profiles.push(profile);
    await select(f, 2); const id = (await f.s("try")).by!;
    await run(f.app.db, "update runs set started_at=? where id=?", new Date(Date.now() - 120000).toISOString(), id);
    await (await import("../../../src/kernel/agent/backends/capacity.ts")).markOutOfQuota(f.app, profile, "usage limit; try again tomorrow");
    await terminal(f, "failed", "usage limit reached");
    expect((await f.s("try")).state).toBe("done"); expect((await trials(f.app, f.item.id)).map((t) => t.state)).toEqual(["reported", "queued"]);
  });
  it("worker 排队后窗口关闭或额度变化时放回队列，不调用模型", async () => {
    const f = await setup(); await select(f, 1); const old = await getRun(f.app, (await f.s("try")).by!);
    const flow = (await itemFlow(f.app, f.item.id))!, hour = new Date().getUTCHours(); f.app.config.timezone = "UTC";
    const begin = (hour + 2) % 24, end = (hour + 3) % 24;
    flow.definition.stages[1].window = `${String(begin).padStart(2, "0")}:00-${String(end).padStart(2, "0")}:00`;
    await run(f.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(flow.definition), f.item.id);
    const fake = vi.spyOn(runner, "runRole");
    await __testHandlers.get("study-trial")!({ app: f.app, run: old, signal: new AbortController().signal, event() {}, output() {} });
    expect(fake).not.toHaveBeenCalled(); expect((await trials(f.app, f.item.id))[0]).toMatchObject({ state: "queued", attempts: 0 }); expect((await f.s("try")).control.runId).toBeUndefined();
  });
  it("定方向 worker 移除记录与历史运行工具；附加工具只从阶段副本读取", async () => {
    const f = await setup(), old = await getRun(f.app, (await f.s("plan")).by!);
    const flow = (await itemFlow(f.app, f.item.id))!; flow.definition.stages[0].tools!.push("read_ledger"); await run(f.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(flow.definition), f.item.id);
    const fake = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
      expect(input.addTools).toContain("propose_directions"); expect(input.addTools).not.toContain("read_ledger");
      expect(input.denyTools).toContain("read_ledger"); expect(input.denyTools).toContain("read_item"); expect(input.task).toContain("覆盖情况");
      return { text: "没有方向", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get("flow-stage")!({ app: f.app, run: old, signal: new AbortController().signal, event() {}, output() {} }); expect(fake).toHaveBeenCalledOnce();
  });
});

describe("记录、发现、证据和权限", () => {
  it("coach 不属于流程阶段，可读本次可读空间的记录，不能越过空间范围", async () => {
    const f = await setup(); await select(f, 1); await result(f, "unclear");
    const finding = await recordFinding(f.app, { item: f.item.id, kind: "defect", title: "退款出口未检查", repro: "虚构样本中的复现步骤", trials: [(await trials(f.app, f.item.id))[0].id] });
    await run(f.app.db, "update study_findings set state='rejected',state_reason='测试夹具缺少前置条件' where id=?", finding);
    const coach = await createRun(f.app, { userId: "owner", kind: "profile-review", title: "复盘研究技能", spaceId: "personal", input: { target: "assistant" } });
    const tools = runner.loadRole("coach", f.app).tools;
    expect(tools).toContain("read_ledger");
    const context: ToolContext = { ...ctx(f, coach.id), role: "coach", tools: new Set(tools) };
    const ledger = await callTool(context, "read_ledger", { item: f.item.id });
    expect(ledger.text).toContain("unclear"); expect(ledger.text).toContain("rejected"); expect(ledger.text).toContain("测试夹具缺少前置条件");
    expect((await one<{ state: string }>(f.app.db, "select state from study_findings where id=?", finding))?.state).toBe("rejected");
    const other = await createSpace(f.app, { name: "另一个研究空间" });
    const hidden = await upsertItem(f.app, undefined, { spaceId: other.id, title: "不可读研究", kind: "watch" }, "user");
    const denied = await callTool(context, "read_ledger", { item: hidden.id });
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain("不能访问");
    const member = await createUser(f.app, { name: "示例成员" }); await addMember(f.app, other.id, member.id);
    expect((await callTool({ ...context, userId: member.id, spaces: null }, "read_ledger", { item: f.item.id })).isError).toBe(true);
  });
  it("定方向即使误授 read_ledger 也拒绝；小结可读", async () => {
    const f = await setup(); const r = (await f.s("plan")).by!;
    expect((await callTool(ctx(f, r), "read_ledger", { item: f.item.id })).isError).toBe(true);
    await expect(() => readLedger(f.app, { item: f.item.id }, r)).rejects.toThrow("定方向");
    await select(f, 1); await result(f); expect((await callTool(ctx(f, (await f.s("summary")).by!), "read_ledger", { item: f.item.id, round: 1 })).text).toContain("passed");
  });
  it("小结按轮次或方向读到试验归属和计数，并用读到的编号结束方向", async () => {
    const f = await setup({ budget: { trials: 2 } });
    const item = f.item.id;
    await select(f, 3);
    await result(f, "passed"); await result(f, "unclear");
    const [first] = await directions(f.app, item);
    await closeDirection(f.app, first.id, "done", "第一轮验收结束\n第一轮结论的后续说明");
    await summary(f); await startRound(f.app, item, owner);

    const plan = planned(3);
    plan.goal = "核验无效参数";
    plan.acceptance = "覆盖三种无效参数";
    plan.trials = plan.trials.map((t) => ({ ...t, check: "执行带无效参数的命令" }));
    await proposeDirections(f.app, { item, directions: [plan] }, await f.by());
    await answerAsk(f.app, (await f.s("plan")).askId!, { choice: 0, by: "owner" });
    await result(f, "failed"); await result(f, "blocked");
    const [, second] = await directions(f.app, item);
    const context = ctx(f, (await f.s("summary")).by!);
    const read = async (filter: Omit<Parameters<typeof readLedger>[1], "item"> = {}) => (await callTool(context, "read_ledger", { item, ...filter })).text;
    const directionSection = (ledger: string) => ledger.split("\n\n## 试验")[0];

    const ledger = await read();
    expect(ledger).toContain("## 方向");
    const current = directionSection(ledger);
    expect(current).toContain(`${second.id} 第 2 轮（active）${plan.goal}`);
    expect(current).toContain(`验收：${plan.acceptance}`);
    expect(current).toContain("passed 0 / failed 1 / blocked 1 / unclear 0 / 未完成 1");
    expect(current).not.toContain(first.id);
    for (const t of await trials(f.app, item)) {
      expect(ledger.split("\n").find((line) => line.startsWith(`${t.id} `))).toContain(`方向 ${t.direction_id}`);
    }

    const byDirection = await read({ direction: first.id });
    const historical = directionSection(byDirection);
    expect(historical).toContain(`${first.id} 第 1 轮（done）${first.goal}`);
    expect(historical).toContain("passed 1 / failed 0 / blocked 0 / unclear 1 / 未完成 0 / 跳过 1");
    expect(historical).toContain("结论：第一轮验收结束");
    expect(byDirection).not.toContain("第一轮结论的后续说明");
    expect(byDirection).not.toContain(second.id);
    const byRound = await read({ round: 2, result: "failed", limit: 1 });
    expect(directionSection(byRound)).toBe(current);
    expect(byRound).not.toContain(first.id);
    expect(await read({ direction: first.id, round: 2 })).not.toContain(first.id);

    const id = current.match(/^([^\s]+) 第 2 轮/m)?.[1];
    const conclusion = "已记下失败和阻塞，剩余样本不再执行";
    const closed = await callTool(context, "close_direction", { direction: id, state: "done", conclusion });
    expect(closed.isError).toBe(false);
    expect(await direction(f.app, second.id)).toMatchObject({ state: "done", conclusion });
    expect(directionSection(await read())).toContain(`结论：${conclusion}`);
    const failed = await callTool(context, "close_direction", { direction: plan.goal, state: "done", conclusion });
    expect(failed.text).toContain("本轮没有可结束的方向");
  });
  it("小结传错方向编号时只提示本研究可结束的方向", async () => {
    const f = await setup(); await select(f, 1); await result(f);
    const [d] = await directions(f.app, f.item.id);
    const other = await upsertItem(f.app, undefined, { title: "另一个研究", spaceId: "personal" }, "user");
    const [unrelated] = await saveProposals(f.app, { item: other.id, directions: [planned(1)] }, 1);
    await confirmDirection(f.app, unrelated.id, "");
    const wrong = { direction: (await trials(f.app, f.item.id))[0].id, state: "done", conclusion: "验收完成" };
    const context = ctx(f, (await f.s("summary")).by!);
    const failed = await callTool(context, "close_direction", wrong);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain("没有这个方向");
    expect(failed.text).toContain(d.id);
    expect(failed.text).toContain(d.goal);
    expect(failed.text).not.toContain(unrelated.id);
    for (const restricted of [{ ...context, writable: [] }, ctx(f)]) {
      expect((await callTool(restricted, "close_direction", wrong)).text).not.toContain(d.id);
    }
  });
  it("产物入库，候选发现不自动成为正式发现，视图带试验依据", async () => {
    const f = await setup(); await select(f, 1); const r = (await f.s("try")).by!, t = (await f.s("try")).control.trialId!;
    const path = join(artifactInbox(f.app, r), "failure.log"); writeFileSync(path, "demo-cli --bad\nexpected: exit 1\nactual: exit 0");
    await expect(reportTrial(f.app, { trial: t, result: "failed", summary: "证据不全", evidence: [path, "missing.log"] },
      { actor: "assistant", runId: r, userId: "owner" })).rejects.toThrow("missing.log");
    expect(await listArtifacts(f.app, r)).toHaveLength(0);
    await reportTrial(f.app, { trial: t, result: "failed", summary: "异常参数返回成功", evidence: [path, path], findings: [{ kind: "defect", title: "异常参数返回成功", repro: "执行 demo-cli --bad，预期 1，实际 0" }] }, { actor: "assistant", runId: r, userId: "owner" });
    expect(await findings(f.app, f.item.id)).toEqual([]); expect(JSON.parse((await trial(f.app, t)).evidence)[0]).toMatch(/^af/); await terminal(f);
    const id = await recordFinding(f.app, { item: f.item.id, kind: "defect", title: "异常参数返回成功", repro: "执行 demo-cli --bad，预期 1，实际 0", trials: [t] });
    const v = await studyView(f.app, f.item.id); expect(v.trials[0].artifacts).toHaveLength(1); expect(v.findings[0]).toMatchObject({ id, trials: [{ id: t, result: "failed", artifacts: [{ kind: "text" }] }] });
  });
  it("发现相近需明确区分，same_as 只合并依据；不能拿无结果或其他研究作依据", async () => {
    const f = await setup(); await select(f, 3); await result(f, "failed"); const t = await trials(f.app, f.item.id);
    const input = { item: f.item.id, kind: "defect" as const, title: "帮助命令输出错误", repro: "运行 demo-cli help，预期显示帮助，实际为空", trials: [t[0].id] };
    const id = await recordFinding(f.app, input); await expect(() => recordFinding(f.app, { ...input, title: "帮助命令输出错误内容" })).rejects.toThrow(id);
    await expect(() => recordFinding(f.app, { ...input, trials: [t[1].id] })).rejects.toThrow("有结果");
    await result(f, "failed"); expect(await recordFinding(f.app, { ...input, trials: [t[1].id], same_as: id })).toBe(id); expect(JSON.parse((await findings(f.app, f.item.id))[0].trials)).toEqual([t[0].id, t[1].id]);
    const second = await recordFinding(f.app, { ...input, title: "帮助命令输出错误内容", distinct_from: [id] }); expect(second).not.toBe(id);
    const other = await upsertItem(f.app, undefined, { title: "另一个研究", spaceId: "personal" }, "user"); await expect(() => recordFinding(f.app, { ...input, item: other.id })).rejects.toThrow("本研究");
  });
  it("结束或放弃必须写结论，未做的跳过", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 3); await result(f);
    const d = (await directions(f.app, f.item.id))[0]; await expect(closeDirection(f.app, d.id, "done", "")).rejects.toThrow("结论");
    await closeDirection(f.app, d.id, "dropped", "范围已足够，不再做剩下的"); expect((await trials(f.app, f.item.id)).map((t) => t.state)).toEqual(["reported", "skipped", "skipped"]); expect((await direction(f.app, d.id)).conclusion).toContain("范围");
  });
  it("本人关闭进行中的方向取消运行并跳过余下试验", async () => {
    const f = await setup(); await select(f, 2); const r = (await f.s("try")).by!, d = (await directions(f.app, f.item.id))[0];
    const reply = await callTool(ctx(f, (await f.s("summary")).by ?? undefined), "close_direction", { direction: d.id, state: "dropped", conclusion: "不再继续" });
    expect(reply.isError).toBe(false); expect((await getRun(f.app, r)).status).toBe("cancelled"); expect((await trials(f.app, f.item.id)).every((t) => t.state === "skipped")).toBe(true); expect((await f.s("try")).state).toBe("done");
  });
  it("写工具校验主人、空间和只读边界", async () => {
    const f = await setup(); await select(f, 1);
    const d = (await directions(f.app, f.item.id))[0].id;
    for (const patch of [{ userId: "another" }, { spaces: [] }, { writable: [] }]) {
      expect((await callTool({ ...ctx(f), ...patch }, "close_direction", { direction: d, state: "done", conclusion: "完成" })).isError).toBe(true);
    }
  });
  it("HTTP 按事项归属授权，发现否决仅改这一条", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 2); await result(f, "failed");
    const t = (await trials(f.app, f.item.id))[0], d = await direction(f.app, t.direction_id);
    const finding = await recordFinding(f.app, { item: f.item.id, kind: "defect", title: "错误参数仍成功", repro: "demo-cli --bad 退出 0", trials: [t.id] });
    const server = await startServer(f.app, { port: 0, quiet: true }); servers.push(server); const url = `/api/items/${f.item.id}/study`;
    await createUser(f.app, { id: "reader-study", name: "成员甲" }); const headers = { authorization: `Bearer ${await createApiToken(f.app, "reader-study")}` };
    expect((await server.inject({ url, headers })).statusCode).toBe(404);
    await expect(() => addMember(f.app, "personal", "reader-study", "editor")).rejects.toThrow(/个人空间/);
    expect((await server.inject({ url, headers })).statusCode).toBe(404);
    expect((await server.inject({ url })).statusCode).toBe(200);
    expect((await server.inject({ method: "POST", url: `${url}/findings/${finding}`, headers, payload: { state: "rejected" } })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url: `${url}/findings/${finding}`, payload: { state: "rejected", reason: "这是预期行为" } })).json().findings[0]).toMatchObject({ state: "rejected", stateReason: "这是预期行为" });
    expect((await server.inject({ method: "POST", url: `${url}/directions/${d.id}/close`, payload: { state: "done", conclusion: "验收完成" } })).json().directions[0].state).toBe("done");
  });
});

describe("没有新发现的轮次", () => {
  it("新建发现打断计数，same_as 合并依据不会冒充这一轮的新发现", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 3); await result(f, "failed");
    const first = (await trials(f.app, f.item.id))[0];
    const input = { item: f.item.id, kind: "defect" as const, title: "异常参数返回成功", repro: "执行 demo-cli --bad，期望 1 实际 0", trials: [first.id] };
    const id = await recordFinding(f.app, input); await summary(f); expect(await idleRounds(f.app, f.item.id)).toBe(0);
    await startRound(f.app, f.item.id, owner); await result(f, "failed");
    const second = (await trials(f.app, f.item.id))[1]; await recordFinding(f.app, { ...input, trials: [second.id], same_as: id }); await summary(f); expect(await idleRounds(f.app, f.item.id)).toBe(1);
    await startRound(f.app, f.item.id, owner); await result(f, "failed");
    await recordFinding(f.app, { ...input, title: "配置文件编码损坏", repro: "读取示例配置，实际乱码", trials: [(await trials(f.app, f.item.id))[2].id] }); await summary(f); expect(await idleRounds(f.app, f.item.id)).toBe(0);
  });
  it("manual 只显示计数不通知，正式新发现打断连续计数", async () => {
    const f = await setup();
    for (let n = 0; n < 3; n++) {
      if (n) await startRound(f.app, f.item.id, owner);
      await proposeDirections(f.app, { item: f.item.id, directions: [] }, await f.by()); await answerAsk(f.app, (await f.s("plan")).askId!, { choice: 0, by: "owner" });
      expect((await flowView(f.app, f.item.id)).flow!.idleRounds).toBe(n + 1);
    }
    expect(await all(f.app.db, "select id from notifications where title like '连着 %'")).toEqual([]);
    expect(await idleRounds(f.app, f.item.id)).toBe(3);
  });
  it("非 manual 三轮无发现停止自动开轮，只通知一次", async () => {
    const f = await setup({}, "done");
    for (let n = 0; n < 3; n++) { await proposeDirections(f.app, { item: f.item.id, directions: [], note: "没有合适方向" }, await f.by()); await answerAsk(f.app, (await f.s("plan")).askId!, { choice: 0, by: "owner" }); }
    expect(await itemFlow(f.app, f.item.id)).toMatchObject({ round: 3, nextRoundAt: null }); expect((await flowView(f.app, f.item.id)).flow!.idleRounds).toBe(3);
    await flowReminders(f.app); await flowReminders(f.app); expect(await all(f.app.db, "select json_extract(context,'$.urgency') urgency from notifications where title='连着 3 轮没有新发现'")).toEqual([{ urgency: "later" }]);
  });
});

describe("研究记录随事项拉取", () => {
  it.skipIf(sqliteOnly("设备间拉取按 SQLite 文件打包、合并"))("三表合并并更新，check 与 JSON 里的材料引用映射到本机", async () => {
    const local = await fixture(), remote = await fixture();
    const a = await appendToSource(local, { spaceId: "personal", kind: "chat", uri: "chat:study", title: "示例讨论", lines: ["共同消息", "本机消息"] });
    const b = await appendToSource(remote, { spaceId: "personal", kind: "chat", uri: "chat:study", title: "示例讨论", lines: ["共同消息", "远端消息"] });
    const item = await upsertItem(remote, undefined, { title: "研究记录拉取", spaceId: "personal" }, "user");
    const p = planned(1); p.trials[0].check = `读 src:${b.id}#L2`;
    const [d] = await saveProposals(remote, { item: item.id, directions: [p] }, 1); await confirmDirection(remote, d.id, "只读材料");
    await putScope(remote, item.id, { repos: [], allowCode: true, thirdParty: true }, "owner");
    await run(remote.db, "update study_directions set workspace_run_id='remote-holder',third_party=1,allow_code=1 where id=?", d.id);
    const t = (await trials(remote, item.id))[0]; await run(remote.db, "update study_trials set result='failed',state='reported',evidence=? where id=?", JSON.stringify([`src:${b.id}#L2`]), t.id);
    const finding = await recordFinding(remote, { item: item.id, kind: "defect", title: "内容遗漏", repro: `核对 src:${b.id}#L2`, trials: [t.id] });
    await run(remote.db, "update study_scopes set push_remote='origin',push_prefix='study/' where item_id=?", item.id);
    await run(remote.db, `insert into study_trials(id,item_id,direction_id,round,seq,object,"check",env,state,result,fix_of,work_id,created_at,updated_at)
      values('st-rerun',?,?,1,2,'复现对象','复现检查','local','reported','passed',?,'run-fix',?,?)`, item.id, d.id, finding, now(), now());
    await run(remote.db, `insert into study_pushes(id,item_id,trial_id,repo,remote,branch,"commit",note,run_id,round,flow_started_at,at)
      values('sp-test',?,'st-rerun','repo-example','origin','study/demo/check','abcdef','验证推送','run-fix',1,'demo',?)`, item.id, now());
    async function pull() {
      const dir = join(local.home, `snapshot-${Math.random().toString(36).slice(2)}`); mkdirSync(dir);
      const archive = join(dir, "snapshot.tar"); await pipeline(await snapshotStream(remote), createWriteStream(archive)); execFileSync("tar", ["-xf", "snapshot.tar"], { cwd: dir });
      const f: Fetched = { dbDir: dir, libraryDir: join(dir, "library"), filesDir: join(dir, "files"), fetchedFiles: readdirSync(join(dir, "files")) };
      try { await mergeLibrary(local, f); } finally { cleanupFetched(f); }
    }
    await pull(); expect((await trial(local, t.id)).check).toBe(`读 src:${a.id}#L3`); expect(JSON.parse((await trial(local, t.id)).evidence)).toEqual([`src:${a.id}#L3`]); expect((await direction(local, d.id)).note).toBe("只读材料"); expect((await findings(local, item.id))[0].id).toBe(finding);
    expect(await scopeView(local, item.id)).toMatchObject({ repos: [], allowCode: true, thirdParty: true });
    expect(await scopeView(local, item.id)).toMatchObject({ pushRemote: "origin", pushPrefix: "study/" });
    expect(await trial(local, "st-rerun")).toMatchObject({ fix_of: finding, work_id: "run-fix", result: "passed" });
    expect((await studyView(local, item.id)).pushes).toMatchObject([{ id: "sp-test", trialId: "st-rerun", remote: "origin", commit: "abcdef" }]);
    expect(await direction(local, d.id)).toMatchObject({ third_party: 1, allow_code: 1, workspace_run_id: null });
    await run(remote.db, "update study_findings set state='confirmed',updated_at='2099-01-01' where id=?", finding); await pull(); expect((await findings(local, item.id))[0].state).toBe("confirmed");
  });
});

describe("真实跑过一轮以后改的", () => {
  it("选了新方向以后，试验都跑完却没写结论的旧方向就此结束", async () => {
    const f = await setup(); await select(f, 1); await result(f, "passed"); await summary(f);
    const first = (await directions(f.app, f.item.id)).find((d) => ["confirmed", "active"].includes(d.state))!;
    await startRound(f.app, f.item.id, owner);
    // Nothing is queued any more, so the planning stage proposes again and the owner picks a new direction.
    await proposeDirections(f.app, { item: f.item.id, directions: [{ ...planned(1), goal: "换一个功能区再看" }] }, await f.by());
    await answerAsk(f.app, (await f.s("plan")).askId!, { choice: 0, by: "owner" });
    const all = await directions(f.app, f.item.id);
    expect(all.find((d) => d.id === first.id)).toMatchObject({ state: "done", conclusion: expect.stringContaining("本人选了新的方向") });
    expect(all.filter((d) => ["confirmed", "active"].includes(d.state)).map((d) => d.goal)).toEqual(["换一个功能区再看"]);
  });
  it("跑不了的试验不算试过：下一次提案里照样排上，并带上上次为什么没跑成", () => {
    const tried = (result: Trial["result"]) => [{ object: "CSV 导出", check: "逗号和引号的转义", result, summary: "工作区里没有可用的解析器" } as Trial];
    const plan = [{ object: "CSV 导出", check: "逗号和引号的转义" }];
    const blocked = reconcile(plan, tried("blocked"));
    expect(blocked.removed).toEqual([]);
    expect(blocked.kept[0].prior).toContain("工作区里没有可用的解析器");
    expect(reconcile(plan, tried("failed")).removed).toHaveLength(1);
    expect(reconcile(plan, tried("passed")).removed).toHaveLength(1);
  });
});

describe("发现写法、改好与避开做过的方向", () => {
  it("覆盖按试验标的功能统计，旧试验按反引号里的命令认；以前的方向和发现标题带给定方向，细节不带", async () => {
    const f = await setup({ budget: { trials: 1 } });
    await writeWorkFile(f.app, { spaceId: "personal", path: capabilitiesPath(f.item.id), text: "# 功能\n## `install` 安装工具\n示例\n## `run` 执行任务\n示例\n## 配置文件\n示例" });
    await expect(proposeDirections(f.app, { item: f.item.id, directions: [{ ...planned(1), trials: [{ object: "安装", check: "断网", features: ["安装"] }] }] }, await f.by())).rejects.toThrow("对不上");
    await proposeDirections(f.app, { item: f.item.id, directions: [{ ...planned(2), trials: [{ object: "断网安装", check: "退出码", features: ["`install` 安装工具"] }, { object: "坏配置", check: "执行 demo run 看报错", features: ["配置文件"] }] }] }, await f.by());
    await answerAsk(f.app, (await f.s("plan")).askId!, { choice: 0, by: "owner" }); await result(f, "failed");
    await run(f.app.db, `insert into study_trials(id,item_id,direction_id,round,seq,object,"check",env,state,result,created_at,updated_at) values('st-old',?,?,1,9,'老试验','执行 demo run --help','','reported','passed',?,?)`, f.item.id, (await directions(f.app, f.item.id))[0].id, now(), now());
    const c = (await coverage(f.app, f.item)).features.map((x) => x.trials); expect(c).toEqual([1, 1, 0]);
    await recordFinding(f.app, { item: f.item.id, kind: "defect", title: "断网安装返回成功", repro: "### 条件\n断网\n### 现象\n退出 0", trials: [(await trials(f.app, f.item.id))[0].id] });
    const m = await planningMaterials(f.app, f.item);
    expect(m).toContain("以前的方向"); expect(m).toContain("逐项核验命令"); expect(m).toContain("断网安装返回成功"); expect(m).not.toContain("### 现象");
  });
  it("对话里重写只留第一次的原文；标为改好排到最后，重新打开清掉；改好的不再交办", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 1); await result(f, "failed");
    const id = await recordFinding(f.app, { item: f.item.id, kind: "gap", title: "报错不带字段名", repro: "一段话", trials: [(await trials(f.app, f.item.id))[0].id] });
    const tool = (a: object, patch: Partial<ToolContext> = {}) => callTool({ ...ctx(f), ...patch }, "revise_study_finding", { item: f.item.id, finding: id, ...a });
    expect((await tool({ title: "别人改" }, { userId: "another" })).isError).toBe(true);
    expect((await tool({})).isError).toBe(true);
    expect((await tool({ state: "rejected" })).isError).toBe(false);
    expect((await tool({ title: "不应保存", state: "fixed" })).isError).toBe(true);
    expect((await findings(f.app, f.item.id))[0]).toMatchObject({ state: "rejected", title: "报错不带字段名", revised: null });
    expect((await tool({ state: "confirmed" })).isError).toBe(false);
    expect((await tool({ repro: "### 条件\n第一版改写", kind: "defect" })).isError).toBe(false);
    await tool({ title: "配置报错不带字段名", repro: "### 条件\n第二版" });
    let v = (await studyView(f.app, f.item.id)).findings[0];
    expect(v).toMatchObject({ kind: "defect", title: "配置报错不带字段名", repro: "### 条件\n第二版", revised: { kind: "gap", title: "报错不带字段名", repro: "一段话" } });
    expect((await tool({ state: "fixed", reason: "提交 abc1234" })).isError).toBe(false);
    v = (await studyView(f.app, f.item.id)).findings[0]; expect(v).toMatchObject({ state: "confirmed", fixedNote: "提交 abc1234" }); expect(v.fixedAt).toBeTruthy();
    expect(await readLedger(f.app, { item: f.item.id }, null)).toContain("已改好：提交 abc1234");
    await putScope(f.app, f.item.id, { allowCode: true }, "owner");
    await expect((await import("../../../src/loops/studies/fix.ts")).queueFindingFix(f.app, f.item.id, id)).rejects.toThrow("改好");
    const server = await startServer(f.app, { port: 0, quiet: true }); servers.push(server);
    const back = (await server.inject({ method: "POST", url: `/api/items/${f.item.id}/study/findings/${id}`, payload: { state: "confirmed" } })).json().findings[0];
    expect(back.fixedAt).toBeNull(); expect(back.fixedNote).toBe("");
  });
  it("本人开始下一轮时写的话，定方向的任务里能看到", async () => {
    const f = await setup({ budget: { trials: 1 } }); await select(f, 1); await result(f); await summary(f);
    await startRound(f.app, f.item.id, owner, new Date(), "这一轮只看配置文件，别再碰安装");
    const task = String((await getRun(f.app, (await f.s("plan")).by!)).input.task);
    expect(task).toContain("这一轮只看配置文件，别再碰安装"); expect(task).toContain("以前的方向");
  });
});
