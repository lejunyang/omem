import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { agentRunError, type AgentEvent } from "../../../../src/kernel/agent/types.ts";
import { runRole } from "../../../../src/kernel/agent/run/runner.ts";
import * as dispatch from "../../../../src/kernel/agent/run/dispatch.ts";
import { addRunEvent, createRun, getRun, ResumeRunAt, runEvents, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { acquire } from "../../../../src/kernel/agent/backends/capacity.ts";
import { policySchema } from "../../../../src/kernel/agent/ai/ai-policy-schema.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { resetDecisionCooldownForTests, setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { all, dbLater } from "../../../../src/core/db.ts";
import { testApp } from "../../../helpers.ts";
import { confirmProbe, probeCloud } from "../../../../src/kernel/agent/backends/cloud-probe.ts";
import { fakeCloudReceipt } from "../../../fake-cloud-probe.ts";
import { policyScope } from "../../../../src/kernel/agent/prompt/ai-policy.ts";

afterEach(() => {
  vi.restoreAllMocks();
  setDecisionFetchForTests(null);
  resetDecisionCooldownForTests();
});

it("internal replay/eval kinds get no policy scope", async () => {
  const app = await testApp();
  try {
    expect(policyScope(app, "replay-arm")).toBeUndefined();
    expect(policyScope(app, "eval-arm")).toBeUndefined();
  } finally { app.db.close(); }
});

it("后端级规则允许调查与交办的默认模型通过运行时的第二次校验", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  try {
    const p = { id: "native", model: "gpt-6.1-sol", effort: "high", transport: "acp" as const,
      command: process.execPath, args: [], env: {}, idleTimeoutMs: 1000 };
    app.config.agents.profiles.push(p);
    const { saveProbe } = await import("../../../../src/loops/improve/probe.ts");
    await saveProbe(app, p.id, { at: new Date().toISOString(), agent: p.id, models: ["GPT-6.1-Sol", "GPT-6.2-Sol"],
      efforts: ["high", "medium"], effortsByModel: { "GPT-6.1-Sol": ["high", "medium"], "GPT-6.2-Sol": ["high"] } });
    const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile) =>
      ({ agent: profile.id, text: "完成", stopReason: "end_turn" }));
    for (const [use, model, effort] of [
      ["ai:native", undefined, undefined],
      ["ai:native", "GPT-6.2-Sol", "high"],
      ["ai:native · GPT-6.1-Sol · high", undefined, undefined],
      ["ai:native · gpt-6.1-sol · high", "GPT-6.1-Sol", "high"],
    ] as const) {
      app.config.agents.policy = policySchema.parse({ classes: { agents: { use: [use], strict: true } } });
      const run = await createRun(app, { userId: "owner", kind: "agent", title: "调查与交办" });
      await expect(runRole(app, { role: "assistant", spaceId: "personal", runId: run.id, task: "核对",
        execution: { profile: p.id, model, effort, source: "user", reason: "指定后端" } })).resolves.toMatchObject({ profileId: p.id });
    }
    expect(backend).toHaveBeenCalledTimes(4);
    const run = await createRun(app, { userId: "owner", kind: "agent", title: "越出指定模型" });
    await expect(runRole(app, { role: "assistant", spaceId: "personal", runId: run.id, task: "核对",
      execution: { profile: p.id, model: "GPT-6.2-Sol", effort: "high", source: "user", reason: "指定模型" } })).rejects.toThrow("不符合规则");
    expect(backend).toHaveBeenCalledTimes(4);
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it("规则里的 AI 占满时：还没开始的回到队列；做了一半的就地等到空位，接着做完", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  try {
    const p = { id: "native", model: "demo", transport: "acp" as const, command: process.execPath, args: [], env: {}, idleTimeoutMs: 1000 };
    app.config.agents.profiles.push(p);
    app.config.agents.policy = policySchema.parse({ classes: {
      writing: { use: ["ai:native"], strict: true },
      routine: { deny: ["model:gemini"], strict: true },
    } });
    app.config.agents.capacity.perModel = 1;
    vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile) => ({ agent: profile.id, text: "完成", stopReason: "end_turn" }));
    const run = await createRun(app, { userId: "owner", kind: "wiki-write", title: "写一页" });
    const waits: string[] = [];
    const stage = () => runRole(app, { role: "wiki-writer", spaceId: "personal", runId: run.id, task: "写",
      onEvent: e => { if (e.type === "status" && e.text?.startsWith("等模型空位")) waits.push(e.text); } });
    let other = await acquire(app, [p], { runId: null });
    await expect(stage()).rejects.toBeInstanceOf(ResumeRunAt);
    expect((await getRun(app, run.id)).output.aiPolicyWaitUntil).toEqual(expect.any(Number));
    // 整理只列排除项。过了旧期限，同一批材料还会等空位。
    const batch = await createRun(app, { userId: "owner", kind: "ingest", title: "整理一批材料" });
    const ingest = () => runRole(app, { role: "ingest", profileId: p.id, spaceId: "personal", runId: batch.id, task: "整理" });
    await setRunOutput(app, batch.id, { aiPolicyWaitUntil: Date.now() - 1 });
    await expect(ingest()).rejects.toBeInstanceOf(ResumeRunAt);
    expect((await getRun(app, batch.id)).output.aiPolicyWaitUntil).toBeNull();
    other.release();
    await expect(ingest()).resolves.toMatchObject({ profileId: p.id });
    await stage();
    other = await acquire(app, [p], { runId: null });
    const next = stage();
    await vi.waitFor(() => expect(waits).toHaveLength(1), 10_000);
    other.release();
    await expect(next).resolves.toMatchObject({ profileId: p.id });
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

it.each(["automatic", "quota", "pinned"] as const)("本机工作区限制覆盖自动选型、额度换后端和流程指派：%s", async route => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  try {
    const [local, cloud, backup] = ["local", "cloud", "backup"].map(id => ({
      id, transport: id === "cloud" ? "doubao" as const : "acp" as const, allowClasses: id === "cloud" ? ["flows" as const] : undefined, command: process.execPath, args: [], env: {}, idleTimeoutMs: 1000,
    }));
    app.config.agents.profiles.push(local, cloud, backup);
    app.config.agents.default = local.id;
    app.config.agents.fallback = [{ profile: cloud.id }, { profile: backup.id }];
    app.config.webUrl = "https://8.8.8.8";
    mkdirSync(join(app.home, "secrets"), { recursive: true });
    writeFileSync(join(app.home, "secrets", "doubao.json"), JSON.stringify({ demo: { appId: "demo", accessToken: "fake", expiresAt: new Date(Date.now() + 7200_000).toISOString() } }));
    Object.assign(app.config.agents.cloudTools, { enabled: true, backends: [cloud.id], credentialIn: "message", tools: ["trial_report"] });
    const probe = await probeCloud(app, cloud.id, async (_app, _profile, req) => ({
      text: fakeCloudReceipt(app, req.prompt.match(/challenge\/([\w-]+)/)![1], "header"), agent: cloud.id, stopReason: "end_turn",
    }), "owner");
    await confirmProbe(app, cloud.id, probe.id, "owner");
    if (route === "automatic") {
      const profiles = [cloud, backup, local];
      app.config.agents.groups.push(...profiles.map(p => ({ id: p.id, name: p.id, items: [{ profile: p.id, note: "" }] })));
      app.config.agents.policy = policySchema.parse({ classes: { flows: { use: profiles.map(p => p.id), order: "fixed", strict: true } } });
    }
    const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile) => ({ agent: profile.id, text: "完成", stopReason: "end_turn" }));
    if (route === "quota") backend.mockRejectedValueOnce(agentRunError("达到额度上限", "quota"));
    const trial = await createRun(app, { userId: "owner", kind: "study-trial", title: "示例试验" });
    const task = runRole(app, { role: "assistant", spaceId: "personal", task: "运行示例项目的测试", runId: trial.id, choose: "tasks",
      addTools: ["trial_report"], requiredTools: ["trial_report"],
      ...(route === "pinned" ? { execution: { profile: cloud.id, source: "flow", reason: "试验阶段指定" } } : {}),
    });
    if (route === "pinned") await expect(task).rejects.toThrow("本机工作区");
    else await expect(task).resolves.toMatchObject({ profileId: backup.id });
    expect(backend.mock.calls.map(call => call[1].id)).toEqual(route === "pinned" ? [] : route === "quota" ? [local.id, backup.id] : [backup.id]);
  } finally {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});

it.each([
  { name: "采用高置信选择并按第二名接手", first: 0.70, second: 0.25, gap: 0.15, order: ["b", "c", "a", "d"], failFirst: true },
  { name: "低于门槛", first: 0.54, second: 0.26, gap: 0.15, order: ["a", "b", "c", "d"] },
  { name: "低于本人设置的最小差距", first: 0.58, second: 0.40, gap: 0.20, order: ["a", "b", "c", "d"] },
  { name: "服务限流", status: 429, first: 0, second: 0, gap: 0.15, order: ["a", "b", "c", "d"] },
  { name: "固定顺序", fixed: true, first: 0, second: 0, gap: 0.15, order: ["a", "b", "c", "d"] },
])("从日常整理运行入口验证$name", async ({ fixed, first, second, gap, order, failFirst, status }) => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  try {
    const names = ["blocked", "a", "b", "c", "d"];
    app.config.agents.default = "blocked";
    app.config.agents.profiles.push(...names.map(id => ({
      id, model: id === "blocked" ? "gemini-neon" : "demo", transport: "acp" as const,
      command: process.execPath, args: [], env: {}, idleTimeoutMs: 1000,
    })));
    app.config.agents.groups.push(...names.map(id => ({ id, name: id, items: [{ profile: id, note: id + "的用途" }] })));
    app.config.agents.routing.automatic = true;
    app.config.agents.policy = policySchema.parse({ classes: { routine: { use: names, order: fixed ? "fixed" : "choose", strict: true, deny: ["model:gemini"] } } });
    app.config.ai.providers = [{ id: "d", name: "测试", kind: "openai", backends: [] }];
    app.config.ai.decision.provider = "d";
    app.config.ai.decision.routeMinGap = gap;
    setKey(app.home, "d", "test-key");
    const judge = vi.fn(async (_url: unknown, _init?: RequestInit) => {
      return status ? new Response("", { status }) : Response.json({ answers: [{ name: "q", type: "choice", choice: "b", probabilities:
        Object.entries({ a: 1 - first - second, b: first, c: second }).map(([value, probability]) => ({ value, probability })) }] });
    });
    setDecisionFetchForTests(judge);
    const backend = vi.spyOn(dispatch, "runBackend").mockImplementation(async (_app, profile) => ({ agent: profile.id, text: "已整理", stopReason: "end_turn" }));
    if (failFirst) backend.mockRejectedValueOnce(new Error("Agent 进程退出（1）"));
    const run = await createRun(app, { userId: "owner", kind: "ingest", title: "整理示例" });
    await runRole(app, { role: "ingest", spaceId: "personal", task: "文".repeat(1501), runId: run.id,
      onEvent: e => dbLater(() => addRunEvent(app, run.id, e.type, e)) });
    expect(backend.mock.calls.map(call => call[1].id)).toEqual(order.slice(0, failFirst ? 2 : 1));
    expect(judge).toHaveBeenCalledTimes(fixed ? 0 : 1);
    if (!fixed) {
      const body = JSON.parse(String(judge.mock.calls[0][1]?.body));
      expect(body.questions[0].choices.map((c: { value: string }) => c.value)).toEqual(["a", "b", "c"]);
      expect(body.input[0].content[0].data).toEqual({ 类别: expect.stringContaining("日常整理"), 任务: "文".repeat(1500) });
    }
    const events = (await runEvents(app, run.id)).filter(e => e.type === "status").map(e => e.data as Extract<AgentEvent, { type: "status" }>);
    const choice = events.find(e => e.choice)?.choice;
    expect(choice).toMatchObject({ class: "routine", order: order.map(id => id + " · demo"), excluded: expect.arrayContaining([expect.stringContaining("不用 model:gemini")]) });
    if (failFirst) expect(events.find(e => e.failover)?.failover).toMatchObject({ inScope: true, to: "c · demo" });
    else if (!fixed) expect(choice).toMatchObject({ reason: expect.stringContaining("按默认先后") });
    expect(await all(app.db, "select taken from decisions where scene='route' and ref=?", run.id)).toEqual(fixed ? [] : [{ taken: order[0] }]);
  } finally {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
}, 60_000);

it("加载旧配置后，档位和候选留在原处，选型照旧，流程档位不接管普通运行", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { chooseAI } = await import("../../../../src/kernel/agent/backends/choose-ai.ts");
  const home = mkdtempSync(join(tmpdir(), "omem-route-"));
  const profiles = ["original", "alternate", "flow-ai"].map(id => ({
    id, transport: "acp" as const, command: process.execPath, args: [], env: {}, model: "demo", idleTimeoutMs: 1000,
  }));
  try {
    for (const useCandidates of [false, true]) {
      writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { profiles, default: "original",
        tiers: { strong: { profile: "flow-ai" } }, routing: { choose: { tasks: "decision" },
          candidates: useCandidates ? [{ profile: "alternate", when: "短任务" }] : [] } } }));
      const app = await testApp(home);
      try {
        const opt = { userId: "owner", scene: "tasks" as const, who: "ingest", task: "整理项目记录", current: profiles[0] };
        // Nothing was copied into the groups: the settings page that edits tiers and candidates still applies.
        expect(app.config.agents.groups.every(g => !g.items.length)).toBe(true);
        // As before the rules: without a decision model, a run of this kind is not re-chosen.
        expect(await chooseAI(app, opt)).toBeNull();
        if (!useCandidates) continue;
        app.config.ai.providers = [{ id: "d", name: "测试", kind: "openai", backends: [] }];
        app.config.ai.decision.provider = "d";
        setKey(home, "d", "test-key");
        setDecisionFetchForTests(async () => Response.json({ answers: [{ name: "q", type: "choice", choice: "c1",
          probabilities: [{ value: "keep", probability: 0.1 }, { value: "c1", probability: 0.9 }] }] }));
        const order = (await chooseAI(app, opt))?.order.map(p => p.id);
        expect(order).toEqual(["alternate", "original"]);
        expect(order).not.toContain("flow-ai");
      } finally { app.db.close(); }
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
});
