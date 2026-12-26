import { seqFilter, seqFind } from "../../../src/core/seq.ts";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { roleFile, roleGroupOf, roleNames, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { __testHandlers, createRun, getRun, listRuns, runUser } from "../../../src/kernel/agent/run/runs.ts";
import { contextConsumers, contextDeclarations } from "../../../src/kernel/modules/context-registry.ts";
import { moduleSwitch, setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { moduleEnabled } from "../../../src/kernel/modules/switch.ts";
import { runPeerCommand } from "../../../src/kernel/peers/peer-exec.ts";
import { defaultSchedule, ensureDefaultSchedules, scheduleLabels, triggerSchedule, upsertSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { consumers } from "../../../src/context/work/consumers.ts";
import { workModule } from "../../../src/context/work/module.ts";
import { personCard, workStateBrief, workStateStamp } from "../../../src/context/work/work-state.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const summary = "项目 A 的发布进入逐项验收，小王负责核对回执。";
const scheduleLabel = "每晚整理工作近况和人物卡：按最近几周本人说过话的会话、打开的文档、编码、事项、会议和找助手做的事，更新个人空间的 state/work 页面，给有新消息、常打交道的人更新人物卡（people/；没有新材料时什么都不做）";
const server = (app: Awaited<ReturnType<typeof testApp>>) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });

async function seed(app: Awaited<ReturnType<typeof testApp>>) {
  await writePage(app, "personal", "state/work", { meta: { title: "工作近况" }, body: `## 摘要\n\n${summary}\n\n## 本人补充\n\n只核对项目 A。` }, { actor: "user", commit: false });
  await writePage(app, "personal", "people/小王", { meta: { title: "小王", summary: "负责项目 A 的验收" }, body: "负责项目 A 的验收。" }, { actor: "user", commit: false });
}

async function child(script: string) {
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 90_000 });
}

afterEach(() => {
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
});

it("全开登记原角色、分组、upkeep、消费者和定时，重复触发与 heartbeat 沿用原排队条件", async () => {
  const app = await testApp();
  const http = await server(app);
  try {
    expect(workModule.requires).toEqual(["wiki"]);
    expect(workModule.adopts).toEqual({ schedules: ["work-state"] });
    expect(roleNames.filter(n => n === "work-state")).toEqual(["work-state"]);
    expect(roleFile("work-state").href).toBe(new URL("../../../src/context/work/roles/work-state.md", import.meta.url).href);
    expect(roleGroupOf("work-state")?.id).toBe("work");
    expect(upkeepRoles.has("work-state")).toBe(true);
    expect(__testHandlers.has("work-state")).toBe(true);
    expect(workModule.consumers).toEqual(consumers.filter(c => c.id === "work-state"));
    expect(contextConsumers().filter(c => c.consumer.id === "work-state")).toHaveLength(1);
    expect(contextConsumers().filter(c => c.consumer.id === "work.agent-work")).toHaveLength(1);
    expect(contextDeclarations().find(c => c.declaration.id === "work")?.owner).toBe("work");
    await ensureDefaultSchedules(app);
    expect(defaultSchedule("work-state")).toMatchObject({ id: "work-state", kind: "work-state", cron: "50 2 * * *", enabled: true });
    expect(scheduleLabels["work-state"]).toBe(scheduleLabel);
    const schedules = (await http.inject("/api/schedules")).json().schedules;
    expect(schedules.filter((s: { id: string }) => s.id === "work-state")).toHaveLength(1);
    // A different beneficiary's run does not suppress this installation's nightly work.
    await createUser(app, { id: "member", name: "示例成员" });
    await createRun(app, { kind: "work-state", userId: "member", spaceId: "personal", title: "成员的整理" });
    expect(await triggerSchedule(app, "work-state")).toBe(true);
    expect(await seqFilter(await listRuns(app, { kind: "work-state" }), async r => await runUser(app, r.id) === "owner")).toHaveLength(1);
    const queued = (await seqFind(await listRuns(app, { kind: "work-state" }), async r => await runUser(app, r.id) === "owner"))!;
    expect(queued).toMatchObject({ kind: "work-state", title: "整理工作近况与人物卡", spaceId: "personal" });
    for (const status of ["queued", "running"]) {
      await run(app.db, "update runs set status=? where id=?", status, queued.id);
      expect(await triggerSchedule(app, "work-state")).toBe(true);
      expect(await listRuns(app, { kind: "work-state" })).toHaveLength(2);
    }
    expect(await triggerSchedule(app, "heartbeat")).toBe(true);
    expect(await triggerSchedule(app, "heartbeat")).toBe(true);
    expect(await listRuns(app, { kind: "heartbeat" })).toHaveLength(1);
  } finally { await http.close(); app.db.close(); }
}, 90_000);

it("HTTP 立即运行和远程定时命令返回时已入库，重复触发保留同一运行", async () => {
  const app = await testApp();
  const http = await server(app);
  try {
    await ensureDefaultSchedules(app);
    const reply = await http.inject({ method: "POST", url: "/api/schedules/work-state/run" });
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toEqual({ ok: true });
    const queued = await listRuns(app, { kind: "work-state" });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ status: "queued", title: "整理工作近况与人物卡", spaceId: "personal" });
    expect(await runUser(app, queued[0].id)).toBe("owner");
    expect(await runPeerCommand(app, "schedule-run", { id: "work-state" })).toEqual({ ok: true });
    expect((await listRuns(app, { kind: "work-state" })).map(r => r.id)).toEqual([queued[0].id]);
    await run(app.db, "update runs set status='done' where id=?", queued[0].id);
    expect(await runPeerCommand(app, "schedule-run", { id: "work-state" })).toEqual({ ok: true });
    expect(await listRuns(app, { kind: "work-state", status: "queued" })).toHaveLength(1);
  } finally { await http.close(); app.db.close(); }
}, 90_000);

it("本机账号不可用时同步报错，不排运行也不更新最后触发时间", async () => {
  const app = await testApp();
  try {
    await ensureDefaultSchedules(app);
    const before = await one(app.db, "select last_run_at from schedules where id='work-state'");
    await run(app.db, "update users set disabled_at=? where id='owner'", "2026-12-10T03:10:00.000Z");
    await expect(() => triggerSchedule(app, "work-state")).rejects.toThrow("这台机器的主人已不可用");
    expect(await listRuns(app, { kind: "work-state" })).toEqual([]);
    expect(await one(app.db, "select last_run_at from schedules where id='work-state'")).toEqual(before);
  } finally { app.db.close(); }
});

it("关闭 work 或 wiki 不列定时、不排运行，库中定时值和页面保留，再开恢复原值", async () => {
  const home = await testHome();
  let app = await testApp(home);
  await seed(app); await ensureDefaultSchedules(app);
  for (const kind of ["todo", "line"] as const) await upsertItem(app, undefined, { userId: "owner", spaceId: "personal", kind, title: `项目 A ${kind}`, status: "open" });
  vi.useFakeTimers();
  await upsertSchedule(app, { id: "work-state", kind: "work-state", cron: "10 3 * * *", enabled: false, config: { sample: "keep" } });
  vi.clearAllTimers(); vi.useRealTimers();
  await run(app.db, "update schedules set last_run_at=? where id='work-state'", "2026-12-10T03:10:00.000Z");
  const before = await one(app.db, "select * from schedules where id='work-state'");
  app.db.close();
  for (const disabled of [["work"], ["wiki"], []]) {
    const off = disabled.length > 0;
    writeHomeConfig(home, { modules: { disabled } });
    app = await testApp(home);
    const http = await server(app);
    try {
      await ensureDefaultSchedules(app);
      expect(moduleEnabled("work")).toBe(!off);
      if (disabled[0] === "wiki") expect(moduleSwitch().off).toContainEqual({ id: "work", because: "wiki" });
      expect(roleNames.includes("work-state")).toBe(!off);
      const agents = (await http.inject("/api/roles")).json();
      expect(agents.some((a: { name: string }) => a.name === "work-state")).toBe(!off);
      expect(__testHandlers.has("work-state")).toBe(!off);
      expect(contextConsumers().some(c => c.consumer.id === "work-state")).toBe(!off);
      expect(contextConsumers().some(c => c.consumer.id === "work.agent-work")).toBe(true);
      const schedules = (await http.inject("/api/schedules")).json().schedules;
      expect(schedules.some((s: { id: string }) => s.id === "work-state")).toBe(!off);
      expect(defaultSchedule("work-state") !== undefined).toBe(!off);
      expect(await one(app.db, "select * from schedules where id='work-state'")).toEqual(before);
      expect((await readPage(app, "personal", "state/work")).body).toContain(summary);
      expect((await personCard(app, { name: "小王" }))?.body).toContain("负责项目 A");
      const items = (await http.inject("/api/items?space=personal")).json();
      expect(items.map((i: { title: string }) => i.title).sort()).toEqual(["项目 A line", "项目 A todo"]);
      expect((await workStateBrief(app)).includes(summary)).toBe(!off);
      expect(await workStateStamp(app) !== null).toBe(!off);
      if (off) {
        expect(() => roleFile("work-state")).toThrow("模块 work 已关闭");
        expect(await triggerSchedule(app, "work-state")).toBe(false);
        await new Promise<void>(r => setImmediate(r));
        expect(await listRuns(app, { kind: "work-state" })).toEqual([]);
        expect(await triggerSchedule(app, "heartbeat")).toBe(true);
        expect(await listRuns(app, { kind: "heartbeat" })).toHaveLength(1);
      } else {
        expect(schedules.find((s: { id: string }) => s.id === "work-state")).toMatchObject({ cron: "10 3 * * *", enabled: false, config: { sample: "keep" } });
      }
    } finally { await http.close(); app.db.close(); }
  }
}, 120_000);

it("已有近况页的本人对话和晨报经真实入口，关闭不带近况，再开恢复", async () => {
  const config = {
    agents: { default: "fake", profiles: [{ id: "fake", command: process.execPath, transport: "acp", args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo" } }] },
  };
  const home = await testHome(config);
  const app = await testApp(home); await seed(app); app.db.close();
  for (const disabled of [[], ["work"], ["wiki"], []]) {
    writeHomeConfig(home, { ...config, modules: { disabled } });
    await child(`
      import assert from "node:assert/strict";
      import "./src/main.ts";
      import { openHome } from "./test/helpers.ts";
      import { startServer } from "./src/app/http/server.ts";
      import { createRun, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
      import { releaseAll } from "./src/kernel/agent/session/sessions.ts";
      import { closeReadProcess } from "./src/context/search/read-process.ts";
      const app = await openHome(${JSON.stringify(home)});
      const http = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
      try {
        await startWorker(app);
        const reply = await http.inject({ method: "POST", url: "/api/ask", payload: { text: "今天先做什么？", space: "personal" } });
        assert.equal(reply.statusCode, 200, reply.body);
        const answer = await waitForRun(app, reply.json().runId);
        assert.equal(answer.status, "done", answer.error);
        const prompt = JSON.parse(answer.output.answer).prompt;
        assert.equal(prompt.includes("## 本人近况\\n\\n"), ${disabled.length === 0}, prompt);
        assert.equal(prompt.includes(${JSON.stringify(summary)}), ${disabled.length === 0}, prompt);
        const brief = await createRun(app, { kind: "brief", userId: "owner", spaceId: "personal", title: "晨报" });
        const done = await waitForRun(app, brief.id);
        assert.equal(done.status, "done", done.error);
        const material = JSON.parse(done.output.summary).prompt;
        assert.equal(material.includes("本人近况（他这段时间"), ${disabled.length === 0}, material);
        assert.equal(material.includes(${JSON.stringify(summary)}), ${disabled.length === 0}, material);
      } finally { stopWorker(); await releaseAll(); closeReadProcess(app); await http.close(); app.db.close(); }
    `);
  }
}, 180_000);

it("关闭重启的 worker 取消旧排队与新排队运行，写原因并保留近况、人物卡和历史", async () => {
  const home = await testHome();
  const app = await testApp(home); await seed(app);
  const queued = await createRun(app, { kind: "work-state", userId: "owner", spaceId: "personal", title: "夜间整理" });
  const pages = await all(app.db, "select id, slug from pages order by slug");
  app.db.close();
  for (const disabled of [["work"], ["wiki"]]) {
    writeHomeConfig(home, { modules: { disabled } });
    await child(`
      import assert from "node:assert/strict";
      import "./src/main.ts";
      import { openHome } from "./test/helpers.ts";
      import { createRun, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
      const app = await openHome(${JSON.stringify(home)});
      try {
        await startWorker(app);
        const old = await waitForRun(app, ${JSON.stringify(queued.id)});
        assert.equal(old.status, "cancelled"); assert.equal(old.error, "模块 work 已关闭");
        const next = await createRun(app, { kind: "work-state", userId: "owner", spaceId: "personal", title: "关闭后整理" });
        const cancelled = await waitForRun(app, next.id);
        assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.error, "模块 work 已关闭");
      } finally { stopWorker(); app.db.close(); }
    `);
  }
  writeHomeConfig(home, {});
  const reopened = await testApp(home);
  try {
    expect(await all(reopened.db, "select id, slug from pages order by slug")).toEqual(pages);
    expect(await getRun(reopened, queued.id)).toMatchObject({ status: "cancelled", error: "模块 work 已关闭" });
    expect(await workStateBrief(reopened)).toContain(summary);
  } finally { reopened.db.close(); }
}, 180_000);

it("关闭后经工具创建 Agent 工作会话和派活看板，HTTP 仍读工作进展", async () => {
  const home = await testHome({
    modules: { disabled: ["work"] },
    longTasks: { auto: { agentWork: false } },
    agents: { default: "fake", profiles: [{ id: "fake", command: process.execPath, transport: "acp", args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo" } }] },
  });
  const app = await testApp(home); await seed(app); app.db.close();
  await child(`
    import assert from "node:assert/strict";
    import "./src/main.ts";
    import { openHome, until } from "./test/helpers.ts";
    import { startServer } from "./src/app/http/server.ts";
    import { createRun, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import { releaseAll } from "./src/kernel/agent/session/sessions.ts";
    import { closeReadProcess } from "./src/context/search/read-process.ts";
    import { run } from "./src/core/db.ts";
    import { createThread, threadMessages } from "./src/kernel/agent/session/threads.ts";
    import { callTool } from "./src/agents/tools.ts";
    import { workInConversation } from "./src/context/work/agent-work.ts";
    const app = await openHome(${JSON.stringify(home)});
    const http = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
      const origin = title => createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title, input: { conversationId: thread.id } });
      const ctx = r => ({ app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" });
      const ask = await origin("核对项目 A");
      const dispatched = await callTool(ctx(ask), "dispatch_work", { title: "分别核对", tasks: [{ title: "资料", goal: "读资料", accept: "给出结论" }, { title: "回执", goal: "读回执", accept: "给出回执" }] });
      assert.ok(!dispatched.isError, dispatched.text);
      const boardReply = await http.inject("/api/agent-work/" + ask.id + "/board");
      assert.equal(boardReply.statusCode, 200, boardReply.body);
      const board = boardReply.json();
      assert.equal(board.tasks.length, 2); assert.equal(board.tasks[0].title, "资料");
      assert.equal((await workInConversation(app, board.workConversationId)).askRunId, ask.id);
      assert.ok((await threadMessages(app, board.workConversationId)).length > 0);
      const second = await origin("继续调研");
      const delegated = await callTool(ctx(second), "run_agent", { name: "assistant", own_topic: true, task: "核对项目 A 的资料" });
      assert.ok(!delegated.isError, delegated.text);
      const detail = (await http.inject("/api/runs/" + second.id)).json();
      assert.ok(detail.run.output.agentWork.workConversationId);
      const work = detail.run.output.agentWork;
      assert.ok((await threadMessages(app, work.workConversationId)).length > 0);
      await run(app.db, "update runs set status='done' where id in (?,?)", ask.id, second.id);
      await startWorker(app);
      for (const id of [...board.tasks.map(t => t.attempts[0].runId), work.rounds[0].runId]) {
        const done = await waitForRun(app, id);
        assert.equal(done.status, "done", done.error);
      }
      // 运行先结束，随后才把回执写回工作会话。
      await until(async () => (await threadMessages(app, work.workConversationId)).some(m => m.role === "assistant"));
      const finished = (await http.inject("/api/agent-work/" + ask.id + "/board")).json();
      assert.ok(finished.tasks.every(t => t.status === "done"));
      assert.ok((await threadMessages(app, work.workConversationId)).some(m => m.role === "assistant"));
    } finally { stopWorker(); await releaseAll(); closeReadProcess(app); await http.close(); app.db.close(); }
  `);
}, 120_000);

it("新清单及部件都能单独原生加载", async () => {
  for (const file of ["src/context/work/module.ts", "src/context/work/module/data.ts", "src/context/work/module/bound.ts", "src/context/work/module/bind.ts"]) {
    await child(`await import(${JSON.stringify(pathToFileURL(resolve(file)).href)})`);
  }
}, 120_000);
