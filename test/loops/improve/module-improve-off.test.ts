import { seqMap } from "../../../src/core/seq.ts";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { loadRole } from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { addMessage, ensureConversation } from "../../../src/kernel/agent/session/threads.ts";
import { declaredRole, roleFile, roleGroupOf, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { peerDiagnostics } from "../../../src/kernel/peers/peer-commands.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { disabledRunModule } from "../../../src/kernel/runs/handlers.ts";
import { defaultSchedule, ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { isTaped, tapePath } from "../../../src/loops/improve/evals/tape.ts";
import { improveModule } from "../../../src/loops/improve/module.ts";
import { replayDigest, resolveEffect } from "../../../src/loops/improve/replay.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["improve"] } };
const owner = "owner";
const ownCases = { cap: "improve.cases.edit", at: "global" } as const;
const rules = {
  "GET /api/replays": { cap: "settings.assistant.view", at: "global" },
  "POST /api/replays/run": { g: "agents.manage" },
  "POST /api/replay-effects/:id/:action": { g: "agents.manage" },
  "GET /api/evals/status": owner, "GET /api/evals/options": owner, "GET /api/evals/cases": ownCases, "POST /api/evals/cases": ownCases,
  "GET /api/evals/cases/preview": ownCases, "GET /api/evals/cases/:id": ownCases, "GET /api/evals/cases/:id/frozen": ownCases,
  "PATCH /api/evals/cases/:id": ownCases, "DELETE /api/evals/cases/:id": ownCases, "GET /api/evals/runs": owner, "POST /api/evals/runs": owner,
  "GET /api/evals/runs/:id": owner, "GET /api/evals/runs/:id/compare": owner, "POST /api/evals/retrieval": owner,
  "GET /api/evals/cases/:id/expectations": ownCases,
  "POST /api/evals/cases/:id/expectations": ownCases,
  "GET /api/evals/expectations": ownCases,
  "POST /api/evals/expectations/:id/review": ownCases,
  "GET /api/evals/cohorts": ownCases,
  "POST /api/evals/cohorts": ownCases,
  "GET /api/evals/cohorts/:id/reports": ownCases,
  "POST /api/evals/knowledge": ownCases,
  "POST /api/evals/knowledge/import": ownCases,
  "GET /api/evals/knowledge/:id": ownCases,
  "GET /api/evals/results": owner, "GET /api/evals/results/:id": owner, "GET /api/evals/results/:id/file": owner, "DELETE /api/evals/results/:id": owner,
};
const kinds = ["replay", "replay-arm", "replay-judge", "eval", "eval-arm", "eval-judge", "eval-author"];
const own = ["replay-judge", "eval-judge", "replay", "replay-arm", "eval", "eval-arm", "improve.eval-collect", "improve.retrieval", "eval-author"];
const core = ["improve.meeting-outcomes", "improve.coach", "outcome-review", "ai-policy-draft", "improve.behavior-changes"];
const commands = {
  replays: "只读：夜间复盘的状态（定时是否打开、replay-judge 的模型、上次结果或没跑的原因、近 28 天胜平负和评判一致数）和最近的复盘（问题、轴、结论、检查、建议）",
  "replay-run": "立即排一次夜间复盘：不带参数按选题规则挑 replay.max 题；run_id 复盘那一次运行（问答或档案运行），axis 指定轴（R1 R2 R3 S1 S2 M1 M2 M3 W1 W2 A1 A2 K1）。没给 replay-judge 选模型时不运行并返回原因",
};
const server = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const agent = (app: App, runId: string): ToolContext => ({ app, runId, spaceId: "personal", spaces: null, userId: "owner", actor: "agent", tools: new Set(toolList().map(t => t.name)) });
const url = (key: string) => key.split(" ")[1].replace(":id/:action", "re0000000/ignore").replace(":id", "ec0000000");

/** The owner's finished question with a thumbs-down: what the nightly collection picks. */
const badAnswer = (app: App) => dbTurn(async () => {
  const conversationId = await ensureConversation(app, { spaceId: "personal" });
  const mid = await addMessage(app, conversationId, "user", "项目 A 的退款要几天");
  const job = await createRun(app, { kind: "ask", spaceId: "personal", userId: "owner", title: "项目 A 的退款要几天", input: { conversationId, messageIds: [mid] } });
  await addMessage(app, conversationId, "assistant", "三天", job.id);
  const at = new Date().toISOString();
  await run(app.db, "update runs set status='done',finished_at=?,output=?,ai=?,beneficiary_id='owner' where id=?",
    at, JSON.stringify({ answer: "三天" }), JSON.stringify({ profile: "sample", model: "sample", effort: "medium" }), job.id);
  await run(app.db, "insert into feedback(id,channel,message_id,run_id,actor_id,actor_kind,emoji,polarity,at) values(?,'lark',?,?,'sample','owner','ThumbsDown','negative',?)",
    "feedback-" + job.id, mid, job.id, at);
  return job;
});

/** A replay finished just now with one suggestion waiting for the owner. */
async function finishedReplay(app: App, baseRunId: string) {
  const at = new Date().toISOString();
  await run(app.db, "insert into replays(id,signal,axis,as_of,base_run_id,at,status,variant,verdict,finished_at) values('rp0000001','negative','S1',?,?,?,'done',?,'win',?)",
    at, baseRunId, at, JSON.stringify({ question: "项目 A 的退款要几天" }), at);
  await run(app.db, "insert into replay_effects(id,replay_id,target_kind,target_id,effect,note,status,at) values('re0000001','rp0000001','source',null,'level','建议降为仅检索','pending',?)", at);
  return new Date(Date.now() - 3600_000).toISOString();
}

afterEach(async () => {
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  await new Promise<void>(r => setImmediate(r));
});

it("全开沿用原规则、定时、角色、工具组、命令和拉取表顺序", async () => {
  const app = await testApp();
  const http = await server(app);
  try {
    expect(improveModule.adopts).toEqual({ roles: ["replay-judge", "eval-judge", "eval-author"], runKinds: kinds, schedules: ["replay", "eval-collect"] });
    expect(improveModule.routes!.rules).toEqual(rules);
    for (const [key, rule] of Object.entries(rules)) {
      expect(ROUTE_RULES[key]).toEqual(rule);
      expect(registeredRoutes.has(key)).toBe(true);
    }
    expect((await http.inject("/api/replays")).statusCode).toBe(200);
    expect((await http.inject("/api/evals/status")).statusCode).toBe(200);
    expect(defaultSchedule("replay")).toMatchObject({ id: "replay", kind: "replay", cron: "30 4 * * *", enabled: false });
    expect(defaultSchedule("eval-collect")).toMatchObject({ id: "eval-collect", kind: "eval-collect", cron: "50 4 * * *", enabled: true });
    expect(improveModule.schedules!.map(s => s.label)).toEqual([
      "夜间复盘：挑最近的问题回到提问时重答，基线和只改一处的变体对比，盲评后把结论用在记忆复核、材料级别和任务选型上（先给 replay-judge 选模型；每晚题数在设置 → 自检与复盘 里改）",
      "评测集收题：每晚归并知识线索，挑被纠正或收到负面反馈的问答，每晚最多 3 题。给 eval-author 单独选了模型后，才会另起运行查证候选、起草预期。清理过期录像。",
    ]);
    // The two judges keep their group and upkeep; as module roles they now come last in it.
    expect(roleGroupOf("replay-judge")?.roles).toEqual(["coach", "listen-coach", "outcome-reviewer", "ai-policy-writer", "replay-judge", "eval-author", "eval-judge"]);
    for (const role of ["replay-judge", "eval-judge", "eval-author"]) {
      expect(upkeepRoles.has(role)).toBe(true);
      expect(roleFile(role).pathname).toMatch(new RegExp(`loops/improve/roles/${role}\\.md$`));
    }
    expect(TOOL_GROUPS.find(g => g.id === "evals")).toEqual({ id: "evals", capability: "improve.cases.edit", label: "评测集：收录原问答和评分要点", doc: "agents", names: true, tools: ["collect_eval_case"] });
    expect(toolList().find(t => t.name === "collect_eval_case")?.module).toBe("improve");
    expect(loadRole("assistant", app).tools).toContain("collect_eval_case");
    for (const kind of kinds) expect(__testHandlers.has(kind)).toBe(true);
    const order = pullTables.map(t => t.name);
    expect(order.slice(order.indexOf("file_variants"), order.indexOf("file_variants") + 4)).toEqual(["file_variants", "replays", "replay_effects", "req_nodes"]);
    expect(pullTables.filter(t => t.name.startsWith("replay"))).toEqual(improveModule.pull!.tables);
    const listed = (await http.inject("/api/peer/commands")).json();
    for (const [name, description] of Object.entries(commands)) expect(listed[name]).toBe(description);
    expect(peerDiagnostics.get("replay")?.label).toBe("夜间重放");
    const status = (await http.inject({ method: "POST", url: "/api/peer/exec", payload: { command: "replays", args: {} } })).json().result;
    expect(status).toMatchObject({ status: { enabled: false, cron: null }, replays: [] });
  } finally { await http.close(); app.db.close(); }
}, 120000);

it("关闭后接口、命令、诊断、工具、角色和消费者撤下，再开恢复", async () => {
  for (const config of [closed, {}]) {
    const app = await testApp(await testHome(config));
    const http = await server(app);
    const off = config === closed;
    try {
      for (const key of Object.keys(rules)) {
        const [method, path] = key.split(" ") as ["GET" | "POST" | "PATCH" | "DELETE", string];
        expect(http.hasRoute({ method, url: path }), key).toBe(!off);
        expect(ROUTE_RULES[key]).toEqual(off ? undefined : rules[key as keyof typeof rules]);
        if (off) expect((await http.inject({ method, url: url(key), payload: method === "GET" ? undefined : {} })).statusCode, key).toBe(404);
      }
      const listed = (await http.inject("/api/peer/commands")).json();
      for (const name of Object.keys(commands)) expect(listed[name]).toBe(off ? undefined : commands[name as keyof typeof commands]);
      const exec = await http.inject({ method: "POST", url: "/api/peer/exec", payload: { command: "replays", args: {} } });
      expect(exec.statusCode).toBe(off ? 400 : 200);
      if (off) expect(exec.body).toContain("没有命令 replays");
      expect(peerDiagnostics.has("replay")).toBe(!off);
      expect(toolList().some(t => t.name === "collect_eval_case")).toBe(!off);
      expect(TOOL_GROUPS.some(g => g.id === "evals")).toBe(!off);
      expect(loadRole("assistant", app).tools.includes("collect_eval_case")).toBe(!off);
      for (const role of ["replay-judge", "eval-judge", "eval-author"]) {
        expect(declaredRole(role)).toBe(true);
        if (off) {
          expect(() => loadRole(role, app)).toThrow(/模块 improve 已关闭/);
          expect(roleGroupOf(role)).toBeUndefined();
          expect(upkeepRoles.has(role)).toBe(false);
        } else expect(loadRole(role, app).name).toBe(role);
      }
      for (const kind of kinds) expect(__testHandlers.has(kind)).toBe(!off);
      const consumers = contextConsumers().filter(c => c.owner === "improve").map(c => c.consumer.id);
      expect(consumers.sort()).toEqual((off ? core : [...core, ...own]).sort());
      expect(new Set(consumers).size).toBe(consumers.length);
      expect((await http.inject("/api/me")).json().modulesOff.includes("improve")).toBe(off);
      // The tables travel with a pull either way.
      expect(pullTables.filter(t => t.name.startsWith("replay")).map(t => t.name)).toEqual(["replays", "replay_effects"]);
    } finally { await http.close(); app.db.close(); }
  }
}, 120000);

it("关闭停止夜间收题和工具录像，定时行和游标原样保留，再开照常收题", async () => {
  let app = await testApp();
  const home = app.home;
  await ensureDefaultSchedules(app);
  await run(app.db, "update schedules set enabled=1,cron='35 3 * * *',config='{\"max\":2}' where id='replay'");
  await run(app.db, "update schedules set cron='55 2 * * *' where id='eval-collect'");
  const stored = () => all(app.db, "select * from schedules where id in ('replay','eval-collect') order by id");
  const before = await stored();
  await badAnswer(app);
  app.db.close(); writeHomeConfig(home, closed); app = await testApp(home);
  let http = await server(app);
  try {
    await ensureDefaultSchedules(app);
    const listed = (await http.inject("/api/schedules")).json().schedules.map((s: { id: string }) => s.id);
    for (const id of ["replay", "eval-collect"]) {
      expect(listed).not.toContain(id);
      expect(defaultSchedule(id)).toBeUndefined();
      expect(await triggerSchedule(app, id)).toBe(false);
      expect((await http.inject({ method: "POST", url: `/api/schedules/${id}/run` })).json()).toEqual({ ok: false });
      expect((await http.inject({ method: "PUT", url: `/api/schedules/${id}`, payload: { enabled: true, cron: "0 1 * * *" } })).statusCode).toBe(404);
    }
    await new Promise<void>(r => setImmediate(r));
    expect(await all(app.db, "select id from eval_cases")).toEqual([]);
    expect(await one(app.db, "select value from kv where key='eval_collect_last'")).toBeUndefined();
    expect(await all(app.db, "select id from runs where kind='replay'")).toEqual([]);
    expect(await stored()).toEqual(before);
    // An ordinary question still goes in and is queued; its calls are not recorded for the evaluation set.
    const asked = await receive(app, { userId: "owner", channel: "web", chatId: "improve-off", text: "项目 A 的排期？" });
    expect(await getRun(app, asked.runId!)).toMatchObject({ kind: "ask", status: "queued" });
    expect(await disabledRunModule({ kind: "ask", input: "{}" }, () => undefined)).toBeUndefined();
    expect(await isTaped(app, asked.runId)).toBe(false);
    expect((await callTool(agent(app, asked.runId!), "list_spaces", {})).isError).toBe(false);
    expect(existsSync(tapePath(app, asked.runId!))).toBe(false);
  } finally { await http.close(); app.db.close(); }
  writeHomeConfig(home, {}); app = await testApp(home);
  http = await server(app);
  try {
    await ensureDefaultSchedules(app);
    expect(await stored()).toEqual(before);
    const asked = await receive(app, { userId: "owner", channel: "web", chatId: "improve-on", text: "项目 A 的排期？" });
    expect(await isTaped(app, asked.runId)).toBe(true);
    expect((await callTool(agent(app, asked.runId!), "list_spaces", {})).isError).toBe(false);
    expect(existsSync(tapePath(app, asked.runId!))).toBe(true);
    expect(await triggerSchedule(app, "eval-collect")).toBe(true);
    await expect.poll(async () => (await all(app.db, "select id from eval_cases where added_by='assistant'")).length).toBe(1);
    // 先收题，再记下这一次的结果。
    await expect.poll(async () => (await one<{ value: string }>(app.db, "select value from kv where key='eval_collect_last'"))?.value).toBeTruthy();
  } finally { await http.close(); app.db.close(); }
}, 120000);

it("关闭后早上卡片没有昨晚复盘，复盘建议不能采纳，再开照常处理", async () => {
  let app = await testApp();
  const home = app.home;
  const since = await finishedReplay(app, (await badAnswer(app)).id);
  expect((await replayDigest(app, since))?.text).toContain("昨晚复盘（1 题）");
  const effects = () => all(app.db, "select * from replay_effects");
  const before = await effects();
  app.db.close(); writeHomeConfig(home, closed); app = await testApp(home);
  let http = await server(app);
  try {
    expect(await replayDigest(app, since)).toBeNull();
    await expect(() => resolveEffect(app, "re0000001", "ignore", "owner")).rejects.toThrow(/模块 improve 已关闭/);
    expect((await http.inject({ method: "POST", url: "/api/replay-effects/re0000001/ignore" })).statusCode).toBe(404);
    expect(await effects()).toEqual(before);
  } finally { await http.close(); app.db.close(); }
  writeHomeConfig(home, {}); app = await testApp(home);
  http = await server(app);
  try {
    expect((await replayDigest(app, since))?.effects).toEqual([{ id: "re0000001", label: "建议降为仅检索" }]);
    expect((await http.inject({ method: "POST", url: "/api/replay-effects/re0000001/ignore" })).json()).toEqual({ status: "ignored", message: "已忽略" });
  } finally { await http.close(); app.db.close(); }
}, 120000);

it("关闭后重开同一数据目录，排队的复盘、评测和两臂取消并写原因", async () => {
  let app = await testApp();
  const home = app.home;
  const queued = await seqMap(kinds, async kind => (await createRun(app, { kind: kind as "replay", title: "排队的复盘或评测", userId: "owner", spaceId: "personal", input: {} })).id);
  app.db.close();
  writeHomeConfig(home, closed);
  // The worker is process-wide and starts only once: exercise its real restart path in a child.
  const script = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { createRun, startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import "./src/kernel/agent/jobs.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      for (const id of ${JSON.stringify(queued)}) {
        const r = await waitForRun(app, id);
        assert.equal(r.status, "cancelled");
        assert.equal(r.error, "模块 improve 已关闭");
      }
      const later = await createRun(app, { kind: "eval", title: "关闭后的评测", userId: "owner", spaceId: "personal", input: {} });
      assert.equal((await waitForRun(app, later.id)).error, "模块 improve 已关闭");
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 120000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);
  writeHomeConfig(home, {}); app = await testApp(home);
  try {
    expect(await all(app.db, "select id from runs where status='cancelled'")).toHaveLength(kinds.length + 1);
  } finally { app.db.close(); }
}, 120000);

it("命令行在模块关闭时拒绝 omem eval 和 omem replay，新文件可单独原生加载", async () => {
  const home = await testHome(closed);
  const env = { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], { env, windowsHide: true, encoding: "utf8", timeout: 120000 });
  for (const args of [["eval", "list"], ["replay", "list"]]) {
    const denied = cli(...args);
    expect(denied.status).toBe(1);
    expect(denied.stderr).toContain("模块 improve 已关闭");
  }
  writeHomeConfig(home, {});
  const listed = cli("eval", "list");
  expect(listed.status, listed.stderr).toBe(0);
  expect(listed.stdout).toContain("题：0 道在用");
  for (const file of ["module.ts", ...["data", "http", "hooks"].map(f => `module/${f}.ts`)]) {
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/loops/improve", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 120000);
