import { seqFlatMap, seqMap } from "../../../src/core/seq.ts";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { callTool, toolList } from "../../../src/agents/tools.ts";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { peerToolContext } from "../../../src/kernel/agent/host/peer-agent.ts";
import { listRoleStates } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { findThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import "../../../src/kernel/agent/jobs.ts";
import { declaredRole, roleFile, roleGroupOf, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { mergeLibrary, type Fetched } from "../../../src/kernel/peers/pull.ts";
import { defaultSchedule, ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { learnModule } from "../../../src/loops/learn/module.ts";
import { sqliteOnly, testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const names = ["create_card", "set_learning_goal", "learning_progress"];
const tables = ["cards", "learn_goals", "card_reviews"];
const closed = { modules: { disabled: ["learn"] } };
const schedule = () => defaultSchedule("learn");
const later = () => new Date(Date.now() + 3600_000).toISOString();

afterEach(async () => {
  vi.restoreAllMocks();
  syncModules({});
  await new Promise<void>(r => setImmediate(r));
});

it("全开沿用学习分组、角色、任务、权限和表顺序，首页与简报保持原输出", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  const tasks: string[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    await prepareRun(app, { ...input, actor: { role: input.role! } });
    tasks.push(input.task);
    return { text: "", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  try {
    expect(TOOL_GROUPS.find(g => g.id === "learning")).toEqual({
      id: "learning", capability: "ask.send", label: "学习", doc: "learning", names: true, tools: names,
    });
    expect(loadRole("assistant", app).tools).toEqual(expect.arrayContaining(names));
    expect(loadRole("tutor", app).tools).toEqual(expect.arrayContaining(["create_card", "learning_progress"]));
    expect(loadRole("tutor", app).tools).not.toContain("set_learning_goal");
    expect(roleGroupOf("tutor")?.id).toBe("wiki");
    expect(roleGroupOf("tutor")?.roles.at(-1)).toBe("tutor");
    expect(upkeepRoles.has("tutor")).toBe(true);
    expect(roleFile("tutor").pathname).toMatch(/loops\/learn\/roles\/tutor\.md$/);
    expect(learnModule.adopts).toEqual({ roles: ["tutor"], runKinds: ["tutor", "learn-feed"], schedules: ["learn"] });
    expect(schedule()).toMatchObject({ id: "learn", kind: "learn", cron: "12-59/15 * * * *", enabled: true });
    expect(learnModule.schedules![0]).toMatchObject({
      label: "学习：每天按学习目标出新卡，到点提醒复习（没有学习目标时什么都不做）" });
    for (const [key, rule] of Object.entries(learnModule.routes!.rules)) {
      expect(rule).toBe("owner");
      expect(ROUTE_RULES[key]).toBe(rule);
      expect(registeredRoutes.has(key)).toBe(true);
    }
    const order = pullTables.map(t => t.name);
    expect(order.slice(order.indexOf("runs"), order.indexOf("messages") + 1))
      .toEqual(["runs", "cards", "learn_goals", "card_interactions", "messages"]);
    expect(order.slice(order.indexOf("run_scope"), order.indexOf("notifications") + 1))
      .toEqual(["run_scope", "card_reviews", "notifications"]);
    expect((await server.inject("/api/home")).json().study).toEqual({ total: 0, due: 0, reviewedToday: 0 });
    const ctx = await peerToolContext(app, { userId: "owner", caller: "test", session: "learning" }, null);
    expect((await callTool(ctx, "create_card", { front: "测试问题", back: "测试答案" })).isError).toBe(false);
    await run(app.db, "update cards set due_at=?", new Date(Date.now() - 60_000).toISOString());
    expect((await server.inject("/api/home")).json().study).toEqual({ total: 1, due: 1, reviewedToday: 0 });
    const briefRun = await createRun(app, { kind: "brief", title: "简报", userId: "owner" });
    await __testHandlers.get("brief")!({ app, run: briefRun, signal: new AbortController().signal, event() {}, output() {} });
    expect(tasks.at(-1)).toContain("学习：1 张卡片到期待复习（共 1 张，今天已复习 0 张），简报里提一句并给出“学习”页入口。");
    // Anki exports all cards in scope even if the web list stops at its first page.
    const importText = (text: string) => server.inject({ method: "POST", url: "/api/cards/import", payload: { text } });
    const rows = Array.from({ length: 1000 }, (_, i) => `问题 ${i}\t第一行<br>第二行`);
    rows.push(" 问题 0 \t重复行");
    expect((await importText(rows.join("\n"))).json()).toEqual({ created: 1000, skipped: 1 });
    await run(app.db, `insert into cards(id, space_id, front, back, state, due_at, created_at, user_id)
      values ('other', 'personal', '其他用户', '', '{}', '', '', 'learner'), ('elsewhere', 'practice', '其他空间', '', '{}', '', '', 'owner')`);
    for (const front of ["#include 的作用", "&#35; 表示什么"])
      expect((await server.inject({ method: "POST", url: "/api/cards", payload: { front } })).statusCode).toBe(200);
    const batch = (await server.inject("/api/cards?space=personal&due=1")).json();
    expect(batch.cards).toHaveLength(50);
    expect(batch.stats.due).toBe(1003);
    expect(Date.parse(batch.asOf)).toBeLessThanOrEqual(Date.now());
    await run(app.db, "update cards set due_at=? where id=?", "2020-01-01T00:00:00.000Z", batch.cards[0].id);
    const round = (await server.inject("/api/cards?space=personal&due=1&asOf=2020-01-02T00:00:00.000Z")).json();
    expect(round.stats.due).toBe(1);
    expect(round.cards).toHaveLength(1);
    const exported = await server.inject("/api/cards/export.txt?space=personal");
    expect(exported.statusCode).toBe(200);
    expect(exported.body.trimEnd().split("\n")).toHaveLength(1003 + 2);
    expect(exported.body).toContain("测试问题\t测试答案");
    expect(exported.body).toContain("问题 0\t第一行<br>第二行");
    expect(exported.body).not.toContain("其他");
    expect(exported.body).toContain("&#35;include 的作用");
    expect((await importText("\uFEFF" + exported.body + "# 备注\n")).json()).toEqual({ created: 0, skipped: 1003 });
    expect((await importText("例句\t释义\n\t缺少题面")).statusCode).toBe(400);
    expect(await one(app.db, "select id from cards where front = '例句'")).toBeUndefined();
    const first = (await server.inject("/api/cards?space=personal&limit=1000")).json();
    // A new card arrives between the first and second pages.
    await run(app.db, `insert into cards(id, space_id, front, back, state, due_at, created_at, user_id)
      values ('late', 'personal', '下一批', '', '{}', '', ?, 'owner')`, new Date(Date.parse(first.asOf) + 1).toISOString());
    const rest = (await server.inject(`/api/cards?space=personal&offset=1000&asOf=${first.asOf}`)).json();
    expect(rest.cards).toHaveLength(3);
    expect(rest.stats.total).toBe(1003);
    expect(new Set([...first.cards, ...rest.cards].map(c => c.id)).size).toBe(1003);
    syncModules(closed);
    await __testHandlers.get("brief")!({ app, run: briefRun, signal: new AbortController().signal, event() {}, output() {} });
    expect(tasks.at(-1)).not.toContain("张卡片到期待复习");
  } finally { await server.close(); app.db.close(); }
}, 120000);

it("重启关闭后所有学习入口撤下，旧队列取消并写原因，再开保留卡片、目标和定时原值", async () => {
  let app = await testApp();
  const home = app.home;
  let server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  await ensureDefaultSchedules(app);
  const goal = (await server.inject({ method: "POST", url: "/api/learn/goals",
    payload: { title: "项目 A 常用知识", spaceId: "personal", remindAt: "00:00" } })).json();
  const ctx = await peerToolContext(app, { userId: "owner", caller: "test", session: "learning" }, null);
  expect((await callTool(ctx, "create_card", { front: "测试问题", back: "测试答案", goal: goal.id })).isError).toBe(false);
  const card = (await one<{ id: string }>(app.db, "select id from cards"))!;
  expect((await server.inject({ method: "POST", url: `/api/cards/${card.id}/review`, payload: { rating: 3 } })).statusCode).toBe(200);
  await run(app.db, "update cards set due_at=? where id=?", new Date(Date.now() - 60_000).toISOString(), card.id);
  expect((await server.inject({ method: "PUT", url: "/api/schedules/learn",
    payload: { enabled: false, cron: "43 6 * * *", config: { batch: 7 } } })).statusCode).toBe(200);
  const stored = async () => Object.fromEntries(await seqMap([...tables, "schedules"], async t => [t, await all(app.db, `select * from ${t}`)]));
  const before = await stored();
  const queued = await seqFlatMap(["tutor", "learn-feed"], kind => seqMap([undefined, later()], async notBefore =>
    (await createRun(app, { kind: kind as "tutor" | "learn-feed", title: "待出卡", spaceId: "personal", userId: "owner", notBefore, input: { goalId: goal.id } })).id));
  await server.close(); app.db.close();
  writeHomeConfig(home, closed);
  // The worker is process-wide and starts only once: exercise its real restart path in a child.
  const script = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { createRun, getRun, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import "./src/kernel/agent/jobs.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      for (const id of ${JSON.stringify(queued)}) {
        const r = await waitForRun(app, id);
        assert.equal(r.status, "cancelled");
        assert.equal(r.error, "模块 learn 已关闭");
      }
      for (const kind of ["tutor", "learn-feed"]) {
        const r = await createRun(app, { kind, title: "关闭后出卡", userId: "owner", spaceId: "personal" });
        assert.equal((await waitForRun(app, r.id)).status, "cancelled");
        assert.equal((await getRun(app, r.id)).error, "模块 learn 已关闭");
      }
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script],
    { windowsHide: true, encoding: "utf8", timeout: 120000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);
  app = await testApp(home);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    const offCtx = await peerToolContext(app, { userId: "owner", caller: "test", session: "closed-learning" }, null);
    for (const name of names) {
      expect(toolList().map(t => t.name)).not.toContain(name);
      expect((await callTool(offCtx, name, {})).isError).toBe(true);
      expect(loadRole("assistant", app).tools).not.toContain(name);
    }
    expect(TOOL_GROUPS.some(g => g.id === "learning")).toBe(false);
    expect(TOOL_GROUPS.find(g => g.id === "english")?.tools).toEqual([]);
    expect(listRoleStates(app).some(r => r.name === "tutor")).toBe(false);
    expect(declaredRole("tutor")).toBe(true);
    expect(() => loadRole("tutor", app)).toThrow(/模块 learn 已关闭/);
    expect(roleGroupOf("tutor")).toBeUndefined();
    expect(upkeepRoles.has("tutor")).toBe(false);
    expect(__testHandlers.has("tutor")).toBe(false);
    expect(__testHandlers.has("learn-feed")).toBe(false);
    for (const key of Object.keys(learnModule.routes!.rules)) {
      const [method, url] = key.replace(":id", card.id).split(" ");
      expect((await server.inject({ method: method as "GET" | "POST" | "PATCH", url, payload: method === "GET" ? undefined : {} })).statusCode).toBe(404);
      expect(ROUTE_RULES[key]).toBeUndefined();
      expect(server.hasRoute({ method: method as "GET" | "POST" | "PATCH", url: key.split(" ")[1] })).toBe(false);
    }
    expect((await server.inject("/api/me")).json().modulesOff).toContain("learn");
    expect((await server.inject("/api/home")).json().study).toEqual({ total: 0, due: 0, reviewedToday: 0 });
    expect((await server.inject("/api/schedules")).json().schedules.some((s: { id: string }) => s.id === "learn")).toBe(false);
    expect(schedule()).toBeUndefined();
    expect((await server.inject({ method: "POST", url: "/api/schedules/learn/run" })).json()).toEqual({ ok: false });
    expect(await all(app.db, "select id from runs where kind in ('tutor','learn-feed') and status='queued'")).toEqual([]);
    expect(await all(app.db, "select id from notifications")).toEqual([]);
    expect(await stored()).toEqual(before);
    expect(pullTables.some(t => tables.includes(t.name))).toBe(false);
    expect(pullTables.some(t => t.name === "card_interactions")).toBe(true);
  } finally { await server.close(); app.db.close(); }
  writeHomeConfig(home, {});
  app = await testApp(home);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    await ensureDefaultSchedules(app);
    expect(await stored()).toEqual(before);
    expect((await server.inject("/api/cards")).json().cards.map((c: { id: string }) => c.id)).toContain(card.id);
    expect((await server.inject("/api/learn/goals")).json().map((g: { id: string }) => g.id)).toContain(goal.id);
    expect(listRoleStates(app).filter(r => r.name === "tutor")).toHaveLength(1);
    expect(__testHandlers.has("tutor")).toBe(true);
    expect(__testHandlers.has("learn-feed")).toBe(true);
    expect(loadRole("tutor", app).tools).toEqual(expect.arrayContaining(["create_card", "learning_progress"]));
    expect(pullTables.filter(t => tables.includes(t.name))).toEqual(learnModule.pull!.tables);
    expect(await triggerSchedule(app, "learn")).toBe(true);
    expect(await all(app.db, "select id from runs where kind='learn-feed' and status='queued'")).toHaveLength(1);
    expect(await all(app.db, "select id from notifications")).toHaveLength(1);
  } finally { await server.close(); app.db.close(); }
}, 120000);

it("关闭后网页、CLI 和飞书聊天拒绝 /review，卡片和复习记录保持原样", async () => {
  let app = await testApp();
  const home = app.home;
  try {
    const ctx = await peerToolContext(app, { userId: "owner", caller: "test", session: "chat-review" }, null);
    expect((await callTool(ctx, "create_card", { front: "测试问题", back: "测试答案" })).isError).toBe(false);
    await run(app.db, "update cards set due_at=?", new Date(Date.now() - 60_000).toISOString());
    const cards = await all(app.db, "select * from cards");
    const reviews = await all(app.db, "select * from card_reviews");
    app.db.close();
    writeHomeConfig(home, closed);
    app = await testApp(home);
    for (const channel of ["web", "cli", "lark"]) {
      const reply = await receive(app, { userId: "owner", channel, chatId: `review-${channel}`, text: "/review" });
      expect(reply).toMatchObject({ reply: "学习模块已关闭", runId: null });
      expect((await findThread(app, reply.thread.id))!.settings.review).toBeUndefined();
    }
    expect(await all(app.db, "select * from cards")).toEqual(cards);
    expect(await all(app.db, "select * from card_reviews")).toEqual(reviews);
    expect(await all(app.db, "select id from runs")).toEqual([]);
    app.db.close();
    writeHomeConfig(home, {});
    app = await testApp(home);
    const resumed = await receive(app, { userId: "owner", channel: "web", chatId: "review-web", text: "/review" });
    expect(resumed.reply).toContain("**测试问题**");
    expect(resumed.thread.settings.review?.stage).toBe("front");
  } finally { app.db.close(); }
}, 120000);

it.each(["front", "rate"] as const)("关闭前残留的 %s 复习会话回数字进入普通助手队列，再开才恢复打分", async stage => {
  let app = await testApp();
  const home = app.home;
  try {
    const ctx = await peerToolContext(app, { userId: "owner", caller: "test", session: "old-chat-review" }, null);
    expect((await callTool(ctx, "create_card", { front: "测试问题", back: "测试答案" })).isError).toBe(false);
    await run(app.db, "update cards set due_at=?", new Date(Date.now() - 60_000).toISOString());
    const threads = [];
    for (const channel of ["web", "cli", "lark"]) {
      const started = await receive(app, { userId: "owner", channel, chatId: `old-review-${channel}`, text: "/review" });
      expect(started.reply).toContain("**测试问题**");
      if (stage === "rate") {
        const answer = await receive(app, { userId: "owner", conversationId: started.thread.id, text: "看答案" });
        expect(answer.reply).toContain("测试答案");
      }
      const thread = (await findThread(app, started.thread.id))!;
      expect(thread.settings.review?.stage).toBe(stage);
      threads.push(thread);
    }
    const cards = await all(app.db, "select * from cards");
    const reviews = await all(app.db, "select * from card_reviews");
    app.db.close();
    writeHomeConfig(home, closed);
    app = await testApp(home);
    for (const thread of threads) {
      const reply = await receive(app, { userId: "owner", conversationId: thread.id, text: "3" });
      expect(reply.reply).toBeNull();
      expect(reply.runId).not.toBeNull();
      expect(await getRun(app, reply.runId!)).toMatchObject({ kind: "ask", status: "queued", input: { conversationId: thread.id, messageIds: [reply.messageId] } });
      expect((await threadMessages(app, thread.id)).at(-1)).toMatchObject({ id: reply.messageId, role: "user", text: "3" });
      expect((await threadMessages(app, thread.id)).at(-1)!.meta.command).toBeUndefined();
      expect((await findThread(app, thread.id))!.settings.review).toEqual(thread.settings.review);
    }
    // Exercise real intake and queueing without starting a worker or an installed agent.
    await new Promise<void>(r => setImmediate(r));
    expect(await all(app.db, "select * from cards")).toEqual(cards);
    expect(await all(app.db, "select * from card_reviews")).toEqual(reviews);
    app.db.close();
    writeHomeConfig(home, {});
    app = await testApp(home);
    const thread = threads[0];
    if (stage === "front") {
      const answer = await receive(app, { userId: "owner", conversationId: thread.id, text: "看答案" });
      expect(answer.reply).toContain("测试答案");
    }
    const scored = await receive(app, { userId: "owner", conversationId: thread.id, text: "3" });
    expect(scored.runId).toBeNull();
    expect(scored.reply).toBe("复习完了，本次 1 张，暂时没有到期的卡。");
    expect(await all(app.db, "select card_id, rating, user_id from card_reviews")).toEqual([
      { card_id: thread.settings.review!.cardId, rating: 3, user_id: "owner" },
    ]);
    expect(await all(app.db, "select * from cards")).not.toEqual(cards);
  } finally { app.db.close(); }
}, 120000);

it.skipIf(sqliteOnly("设备拉取使用 SQLite 文件"))("关闭后真实拉取不合入学习新数据，再开恢复合并", async () => {
  const local = await testApp(), remote = await testApp();
  const server = await startServer(remote, { port: 0, host: "127.0.0.1", quiet: true });
  const library = await testHome();
  try {
    const goalReply = await server.inject({ method: "POST", url: "/api/learn/goals", payload: { title: "项目 A", spaceId: "personal" } });
    expect(goalReply.statusCode).toBe(200);
    const goal = goalReply.json();
    const ctx = await peerToolContext(remote, { userId: "owner", caller: "test", session: "learning-pull" }, null);
    expect((await callTool(ctx, "create_card", { front: "测试问题", back: "测试答案", goal: goal.id })).isError).toBe(false);
    const card = (await one<{ id: string }>(remote.db, "select id from cards"))!;
    expect((await server.inject({ method: "POST", url: `/api/cards/${card.id}/review`, payload: { rating: 3 } })).statusCode).toBe(200);
    for (const t of tables) expect(await all(remote.db, `select * from ${t}`), t).toHaveLength(1);
    const fetched: Fetched = { dbDir: remote.home, libraryDir: library, filesDir: remote.filesDir, fetchedFiles: [] };
    syncModules(closed);
    await mergeLibrary(local, fetched);
    for (const t of tables) expect(await all(local.db, `select * from ${t}`)).toEqual([]);
    syncModules({});
    await mergeLibrary(local, fetched);
    for (const t of tables) expect(await all(local.db, `select * from ${t}`), t).toHaveLength(1);
  } finally { await server.close(); local.db.close(); remote.db.close(); }
}, 120000);

it("命令行按真实数据目录开关列工具，所有新文件可单独原生加载", async () => {
  const home = await testHome(closed);
  const env = { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args],
    { env, windowsHide: true, encoding: "utf8", timeout: 120000 });
  const help = cli("tool", "help");
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).not.toMatch(/create_card|set_learning_goal|learning_progress/);
  const denied = cli("tool", "create_card", "front=测试问题", "back=测试答案");
  expect(denied.status).toBe(1);
  expect(denied.stdout + denied.stderr).toMatch(/没有这个工具/);
  writeHomeConfig(home, {});
  const restored = cli("tool", "learning_progress");
  expect(restored.status, restored.stderr).toBe(0);
  expect(restored.stdout).toContain("还没有学习目标");
  for (const file of ["module.ts", ...["data", "http", "bound", "bind", "hooks"].map(f => `module/${f}.ts`)]) {
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/loops/learn", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 120000);
