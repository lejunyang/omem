import { spawnSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { defineMetric, getMetric, metricPoints, recordPoints } from "../../../src/context/metrics/metrics.ts";
import * as expiry from "../../../src/context/items/changes/expiry.ts";
import * as lifecycle from "../../../src/context/items/changes/lifecycle.ts";
import * as sharedLines from "../../../src/context/items/members/shared-lines.ts";
import { getItem, upsertItem } from "../../../src/context/items/store.ts";
import * as today from "../../../src/context/items/today.ts";
import type { App } from "../../../src/core/app.ts";
import { one, run, dbTurn } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { loadRole } from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { itemFocus } from "../../../src/kernel/agent/session/turn-context.ts";
import { focusBlock } from "../../../src/kernel/agent/session/turn-focus.ts";
import { decisionReady, setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { startHealth } from "../../../src/kernel/base/diagnostics/health.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextConsumer, contextDeclaration } from "../../../src/kernel/modules/context-registry.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { mergeLibrary } from "../../../src/kernel/peers/pull.ts";
import { ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import * as assist from "../../../src/loops/intake/listen-assist.ts";
import "../../../src/main.ts";
import { enableDefinitions, sqliteOnly, testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["metrics"] } };
const metricNames = ["metric_define", "metric_record", "metric_read"];
const consumers = ["metrics.collect-due", "metrics.agent-collection"];
const cap = { cap: "metrics.view", at: "list" };
const serve = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const tool = (app: App): ToolContext => ({
  app, userId: "owner", runId: null, actor: "agent", spaceId: "personal", spaces: null, tools: null,
});

afterEach(() => {
  setDecisionFetchForTests(null);
  vi.restoreAllMocks();
  syncModules({});
  registeredRoutes.clear();
});

it("指标工具、六条接口和焦点随开关恢复，工作文件和既有数据保留", async () => {
  const home = await testHome();
  const setup = await testApp(home);
  const item = await upsertItem(setup, undefined, { kind: "todo", title: "项目 A 的入口" }, "user");
  const metric = await defineMetric(setup, { name: "入口请求量", itemId: item.id, baseline: 10, query: "读取每日统计" });
  const point = { value: 25, at: new Date().toISOString(), dims: { 端: "网页" } };
  await recordPoints(setup, metric.id, [point]);
  const proposed = await defineMetric(setup, { name: "入口成功率", schedule: "daily", query: "读取每日统计", why: "入口是否稳定" }, { by: "agent" });
  const before = { metric: await getMetric(setup, metric.id), points: await metricPoints(setup, metric.id) };
  setup.db.close();

  const detail = `/api/metrics/${metric.id}`;
  const endpoints = [
    { method: "GET", url: "/api/metrics", rule: cap, body: expect.arrayContaining([expect.objectContaining({ id: metric.id, points: 1 })]) },
    { method: "GET", url: "/api/metrics/providers", rule: cap, body: [] },
    { method: "GET", url: "/api/metrics/files", rule: cap, body: [] },
    { method: "GET", url: detail, rule: { cap: "metrics.view", at: "metric:p.id" }, body: { metric: { id: metric.id, name: metric.name }, points: before.points } },
    { method: "PUT", url: `/api/metrics/${proposed.id}`, rule: { cap: "metrics.edit", at: "metric:p.id" }, payload: { description: "示例日报" }, body: { id: proposed.id, description: "示例日报" } },
    { method: "POST", url: "/api/metrics/decide", rule: "self", payload: { ids: [proposed.id], status: "active" }, body: { changed: [{ id: proposed.id, status: "active" }] } },
  ] as const;

  for (const config of [{}, closed, {}]) {
    const off = config === closed;
    writeHomeConfig(home, config);
    const app = await testApp(home);
    const http = await serve(app);
    try {
      expect((await http.inject("/api/me")).json().modulesOff.includes("metrics")).toBe(off);
      expect(contextDeclaration("definitions")?.owner).toBe("sources");
      expect(contextDeclaration("metrics")?.owner).toBe("metrics");
      for (const id of consumers) expect(contextConsumer(id)?.owner).toBe(off ? undefined : "metrics");
      for (const name of metricNames) {
        expect(toolList().filter(t => t.name === name).map(t => t.module)).toEqual(off ? [] : ["metrics"]);
        expect(loadRole("assistant", app).tools.includes(name)).toBe(!off);
        if (off) expect((await callTool(tool(app), name, {})).isError).toBe(true);
      }
      expect(TOOL_GROUPS.find(group => group.id === "data")).toEqual(off ? undefined : {
        id: "data", capability: "metrics.edit", label: "数据：指标、采集和报表", doc: "data", tools: metricNames,
      });
      const focus = await focusBlock(app, await itemFocus(app, await getItem(app, item.id), "explicit"), "owner");
      expect(focus.text).toContain(item.title);
      expect(focus.text.includes("越过门槛 · 入口请求量")).toBe(!off);
      expect(await getMetric(app, metric.id)).toEqual(before.metric);
      expect(await metricPoints(app, metric.id)).toEqual(before.points);
      for (const { method, url, rule, body, ...options } of endpoints) {
        const key = `${method} ${url.replace(metric.id, ":id").replace(proposed.id, ":id")}`;
        expect(ROUTE_RULES[key]).toEqual(off ? undefined : rule);
        const response = await http.inject({ method, url, ...options });
        expect(response.statusCode, response.body).toBe(off ? 404 : 200);
        if (!off) expect(response.json()).toMatchObject(body);
      }
      expect((await http.inject("/api/work-files/records")).json()).toMatchObject({ changed: 0 });
      expect((await http.inject({ method: "POST", url: "/api/work-files/records", payload: { action: "apply" } })).statusCode).toBe(200);
      const tables = pullTables.map(table => table.name);
      expect(tables.slice(tables.indexOf("listen_problems"), tables.indexOf("listen_problems") + 4))
        .toEqual(["listen_problems", "metrics", "metric_points", "source_node_levels"]);
    } finally {
      await http.close();
      app.db.close();
    }
  }
}, 60000);

it("关闭指标后仍可写、读、查重和晋升口径", async () => {
  const app = await testApp(await testHome(closed));
  const http = await serve(app);
  try {
    await createSpace(app, { id: "project-a", name: "项目 A" });
    await enableDefinitions(app, "personal", "project-a");
    const path = "数据/口径/示例系统/订单.md";
    const content = "# 订单\n\n- 系统：示例系统\n- 别名：database.orders\n\n订单号只统计已提交的记录。";
    const write = await callTool(tool(app), "write_file", { space: "personal", path, content });
    expect(write.isError, write.text).toBe(false);
    const source = /src:[\w-]+/.exec(write.text)?.[0];
    expect(source).toBeTruthy();
    const read = await callTool(tool(app), "read_source", { source });
    expect(read.isError, read.text).toBe(false);
    expect(read.text).toContain("只统计已提交的记录");
    const duplicate = await callTool(tool(app), "write_file", {
      space: "personal", path: "数据/口径/示例系统/另一份.md", content: "# ORDERS",
    });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.text).toContain(`已经有口径条目：${path}`);
    const proposed = await http.inject({
      method: "POST", url: "/api/proposals",
      payload: { kind: "metric.promote", input: {
        source, to: { level: "space", spaceId: "project-a" },
        content: { path, text: content, sourceRefs: [], excerpt: { start: 0, end: content.length } },
      } },
    });
    expect(proposed.statusCode, proposed.body).toBe(200);
    const proposal = proposed.json();
    expect(proposal).toMatchObject({ state: "pending", ref: { kind: "metric.promote" } });
    const adopted = await http.inject({
      method: "POST", url: `/api/proposals/metric.promote/${proposal.ref.id}/decide`,
      payload: { action: "adopt", version: proposal.version },
    });
    expect(adopted.statusCode, adopted.body).toBe(200);
    expect(adopted.json().state).toBe("applied");
    expect((await callTool(tool(app), "read_source", { source: adopted.json().resultRefs[0] })).text).toContain(content.split("\n").at(-1));
  } finally {
    await http.close();
    app.db.close();
  }
});

it("实际调度关闭时不采集、不清点，巡检后续步骤和宿主数据连续，再开恢复", async () => {
  const home = await testHome(closed);
  const afterCollect = [vi.spyOn(assist, "assistDue"), vi.spyOn(sharedLines, "sharedLinesDue"),
    vi.spyOn(today, "morningDue"), vi.spyOn(lifecycle, "lineLifecycleDue")];
  const sweepFinished = vi.spyOn(expiry, "expiringForReview");
  const judge = vi.fn(async () => Response.json({ answers: [{ type: "predicate", name: "q", probability: 0.9 }] }));
  setDecisionFetchForTests(judge);
  const app = await testApp(home);
  const http = await serve(app);
  try {
    app.config.ai.providers = [{ id: "sample", name: "示例决策", kind: "openai", backends: [] }];
    app.config.ai.decision = { provider: "sample", model: "example", fallback: "general", gatekeeper: true };
    setKey(home, "sample", "test-key");
    expect(await decisionReady(app)).toBe(true);
    app.config.items.expiry = true;
    const proposed = await defineMetric(app, { name: "请求通过率", schedule: "daily", query: "示例日报", why: "请求是否正常通过" }, { by: "agent" });
    const previous = await dbTurn(async () => {
      const previous = await createRun(app, { kind: "agent", userId: "owner", spaceId: "personal", title: "前日的运行" });
      await run(app.db, "update runs set status='done', created_at=? where id=?", new Date(Date.now() - 86400_000).toISOString(), previous.id);
      return previous;
    });
    await ensureDefaultSchedules(app);
    const listed = (await http.inject("/api/schedules")).json().schedules;
    expect(listed).toEqual(expect.arrayContaining([expect.objectContaining({ id: "heartbeat" }), expect.objectContaining({ id: "item-sweep" })]));
    expect(await triggerSchedule(app, "heartbeat")).toBe(true);
    const [job] = await listRuns(app, { kind: "heartbeat" });
    expect(job.status).toBe("queued");
    // Execute the registered handler for this real scheduled run without processing the rest of the queue.
    const output = await __testHandlers.get("heartbeat")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    expect(output).toMatchObject({ quiet: true });
    for (const step of afterCollect) expect(step).toHaveBeenCalledOnce();
    expect(await metricPoints(app, "omem.runs")).toEqual(expect.arrayContaining([expect.objectContaining({ value: 1, dims: expect.objectContaining({ kind: "agent" }) })]));

    let at = Date.now();
    const stopHealth = await startHealth(app, { now: () => at });
    try {
      at += 3600_000;
      await app.events.emit("close");
      expect(await one(app.db, "select metric_id from metric_points where metric_id like 'omem.health.%' limit 1")).toBeTruthy();
    } finally { stopHealth(); }

    expect(await triggerSchedule(app, "item-sweep")).toBe(true);
    await expect.poll(() => sweepFinished.mock.calls.length).toBe(1);
    expect(judge).not.toHaveBeenCalled();
    expect((await listRuns(app, { kind: "agent" })).filter(r => r.input.metricCollect)).toEqual([]);
    expect(await getMetric(app, proposed.id)).toEqual(proposed);
    expect(await one(app.db, "select value from kv where key = ?", `metric_judged:${proposed.id}`)).toBeUndefined();

    syncModules({});
    expect(await triggerSchedule(app, "item-sweep")).toBe(true);
    await expect.poll(() => sweepFinished.mock.calls.length).toBe(2);
    expect(judge).toHaveBeenCalledOnce();
    expect(await one(app.db, "select value from kv where key = ?", `metric_judged:${proposed.id}`)).toBeTruthy();
    await __testHandlers.get("heartbeat")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    expect((await listRuns(app, { kind: "agent" })).filter(r => r.input.metricCollect).map(r => r.input.metricCollect)).toEqual([[proposed.id]]);
  } finally {
    await http.close();
    app.db.close();
  }
});

it("关闭后重启的真实 worker 取消指标采集，普通 agent 运行照常交给 handler", async () => {
  const home = await testHome();
  const app = await testApp(home);
  const metric = await defineMetric(app, { name: "处理次数", query: "读取每日统计" });
  const base = { kind: "agent", userId: "owner", spaceId: "personal", title: "排队的运行" } as const;
  const pending = await createRun(app, { ...base, input: { metricCollect: [metric.id] } });
  const ordinary = await createRun(app, base);
  app.db.close();
  writeHomeConfig(home, closed);
  const script = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { registerHandler, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import "./src/main.ts";
    const app = await openHome(${JSON.stringify(home)});
    registerHandler("agent", async ({ run }) => {
      assert.equal(run.id, ${JSON.stringify(ordinary.id)});
      return { sample: true };
    });
    try {
      await startWorker(app);
      const collected = await waitForRun(app, ${JSON.stringify(pending.id)});
      assert.equal(collected.status, "cancelled");
      assert.equal(collected.error, "模块 metrics 已关闭");
      assert.equal((await waitForRun(app, ${JSON.stringify(ordinary.id)})).status, "done");
    } finally {
      stopWorker();
      app.db.close();
    }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    windowsHide: true, encoding: "utf8", timeout: 30000,
  });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);
});

it.skipIf(sqliteOnly("设备拉取只合并 SQLite 数据目录"))("指标关闭时设备拉取仍合并指标及数据点", async () => {
  const remote = await testApp();
  const metric = await defineMetric(remote, { name: "远端请求量", query: "读取每日统计" });
  await recordPoints(remote, metric.id, [{ value: 42, dims: { 端: "网页" } }]);
  const expected = { metric: await getMetric(remote, metric.id), points: await metricPoints(remote, metric.id) };
  remote.db.close();
  const app = await testApp(await testHome(closed));
  try {
    expect(await mergeLibrary(app, remote.home)).toMatchObject({ metrics: { added: 1 }, metric_points: { added: 1 } });
    expect(await getMetric(app, metric.id)).toEqual(expected.metric);
    expect(await metricPoints(app, metric.id)).toEqual(expected.points);
  } finally { app.db.close(); }
});
