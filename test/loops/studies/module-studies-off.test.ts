import { seqMap } from "../../../src/core/seq.ts";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import YAML from "yaml";
import { callTool, toolList } from "../../../src/agents/tools.ts";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { now } from "../../../src/core/util.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { peerToolContext } from "../../../src/kernel/agent/host/peer-agent.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { runKinds } from "../../../src/kernel/agent/run/run-kinds.ts";
import { __testHandlers, createRun } from "../../../src/kernel/agent/run/runs.ts";
import "../../../src/kernel/agent/jobs.ts";
import { answerAsk, createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { sweepStaleAsks } from "../../../src/kernel/asks/ask-expiry.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { extensions } from "../../../src/kernel/modules/extension-points.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../src/loops/flows/engine.ts";
import { changeStage, getStage, itemFlow } from "../../../src/loops/flows/store.ts";
import { backfillStudyFollow } from "../../../src/loops/studies/auto-follow.ts";
import { studiesModule } from "../../../src/loops/studies/module.ts";
import { proposeDirections } from "../../../src/loops/studies/service.ts";
import * as studyBrief from "../../../src/loops/studies/study-brief.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["studies"] } };
const tools = ["propose_directions", "trial_report", "read_ledger", "record_finding", "revise_study_finding", "queue_study_fixes", "close_direction", "study_push"];
const rules = {
  "GET /api/items/:id/study": "self",
  "GET /api/items/:id/study/scope": "self",
  "PUT /api/items/:id/study/scope": "self",
  "POST /api/items/:id/study/findings/:finding/fix": { code: "any" },
  "POST /api/items/:id/study/fix-queue": { code: "any" },
  "DELETE /api/items/:id/study/fix-queue/:finding": { code: "any" },
  "POST /api/items/:id/study/choose": "self",
  "POST /api/items/:id/study/findings/:finding": "self",
  "POST /api/items/:id/study/directions/:direction/close": "self",
  "POST /api/peer/trial": "owner",
  "GET /api/peer/trial/:id": "owner",
  "POST /api/peer/trial/:id/cancel": "owner",
};
const tables = ["study_scopes", "study_directions", "study_trials", "study_findings", "study_pushes"];
const consumers = ["study-trial", "studies.ledger", "studies.auto-follow"];
const later = () => new Date(Date.now() + 3600_000).toISOString();
const flow = (id: string, stages: object[]) => YAML.stringify({ id, name: "示例研究", stages });
type App = Awaited<ReturnType<typeof testApp>>;

afterEach(async () => {
  vi.restoreAllMocks();
  syncModules({});
  await new Promise<void>(r => setImmediate(r));
});

/** A study waiting on the owner's choice of directions: the old `study-plan` card. */
async function planned(app: App) {
  app.config.flows.autoAdvance = 100;
  const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "示例研究" }, "user");
  await saveFlow(app, flow("plan-study", [
    { id: "plan", name: "定方向", by: { run: {} }, tools: ["propose_directions"] },
    { id: "try", name: "试验", by: { object: "trials" } },
  ]), "user");
  await startFlow(app, item.id, "plan-study", { actor: "owner", userId: "owner" });
  const runId = (await getStage(app, item.id, "plan")).control.runId!;
  await proposeDirections(app, { item: item.id, directions: [{ goal: "核对退出码", approach: "运行示例", acceptance: "逐项通过", trials: [{ object: "示例命令", check: "检查退出码" }] }] },
    { actor: "assistant", userId: "owner", runId });
  await run(app.db, "update runs set status='done',started_at=?,finished_at=? where id=?", now(), now(), runId);
  return { item, ask: (await getStage(app, item.id, "plan")).askId! };
}

it("全开时研究的分组、工具、接口、运行种类、拉取顺序、消费者和简报段照旧", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  const tasks: string[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    await prepareRun(app, { ...input, actor: { role: input.role! } });
    tasks.push(input.task);
    return { text: "", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  try {
    expect(studiesModule.adopts).toEqual({ runKinds: ["peer-trial"] });
    expect(studiesModule.askHandlers).toEqual(["study-plan", "study-escalate", "study-next-round"]);
    expect(studiesModule.runInputKeys).toEqual(["studyFindingId"]);
    expect(TOOL_GROUPS.find(g => g.id === "study")).toEqual({ id: "study", capability: "studies.view", label: "研究：方向、试验和发现", doc: "flows", names: true, tools });
    expect(toolList().map(t => t.name)).toEqual(expect.arrayContaining([...tools, "record_follow_trial"]));
    expect(loadRole("supervisor", app).tools).toEqual(expect.arrayContaining(["record_follow_trial", "read_ledger", "revise_study_finding", "queue_study_fixes"]));
    expect(studiesModule.routes!.rules).toEqual(rules);
    expect(studiesModule.routes!.legacy).toEqual(Object.keys(rules));
    for (const [key, rule] of Object.entries(rules)) {
      expect(ROUTE_RULES[key]).toEqual(rule);
      expect(registeredRoutes.has(key)).toBe(true);
    }
    expect((runKinds as readonly string[]).includes("peer-trial")).toBe(false);
    expect(__testHandlers.has("peer-trial")).toBe(true);
    const order = pullTables.map(t => t.name);
    expect(order.slice(order.indexOf("item_stage_log"), order.indexOf("item_changes") + 1)).toEqual(["item_stage_log", ...tables, "item_tickets", "item_changes"]);
    expect(pullTables.filter(t => tables.includes(t.name))).toEqual(studiesModule.pull!.tables);
    const found = contextConsumers().filter(c => consumers.includes(c.consumer.id));
    expect(found.map(c => [c.consumer.id, c.owner])).toEqual(consumers.map(id => [id, "studies"]));
    // The brief's “上一轮的探索” comes from the module, word for word.
    const since = new Date(Date.now() - 86400_000).toISOString(), until = now();
    expect(extensions("briefSections")).toHaveLength(1);
    expect(await extensions("briefSections")[0](app, since, until)).toBe(await studyBrief.studyBrief(app, since, until));
    vi.spyOn(studyBrief, "studyBrief").mockResolvedValue("## 上一轮的探索\n\n### 示例研究 · 第 1 轮");
    const brief = await createRun(app, { kind: "brief", title: "简报", userId: "owner" });
    const ctx = { app, run: brief, signal: new AbortController().signal, event() {}, output() {} };
    await __testHandlers.get("brief")!(ctx);
    expect(tasks.at(-1)).toContain("时间范围：");
    expect(tasks.at(-1)).toContain("\n\n## 上一轮的探索\n\n### 示例研究 · 第 1 轮\n\n");
    syncModules(closed);
    expect(extensions("briefSections")).toEqual([]);
    await __testHandlers.get("brief")!(ctx);
    expect(tasks.at(-1)).not.toContain("上一轮的探索");
  } finally { await server.close(); app.db.close(); }
}, 120000);

it("关着重启：旧研究卡失效、排队的派来试验和修复取消、试验运行停阶段，入口撤下，再开数据原样恢复", async () => {
  let app = await testApp();
  const home = app.home;
  const { item, ask } = await planned(app);
  expect(await getAsk(app, ask)).toMatchObject({ status: "pending", handler: "study-plan" });
  // A trials stage doing with its trial's run queued: the flow's own run kind, its handler the flow's.
  const other = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "示例试验" }, "user");
  await saveFlow(app, flow("trial-study", [{ id: "try", name: "试验", by: { object: "trials" } }, { id: "check", name: "核对", by: "owner" }]), "user");
  await startFlow(app, other.id, "trial-study", { actor: "owner", userId: "owner" });
  const trialRun = (await createRun(app, { kind: "study-trial", spaceId: "personal", userId: "owner", title: "试验",
    input: { itemId: other.id, flowStartedAt: (await itemFlow(app, other.id))!.startedAt, stageId: "try", trialId: "st-none" } })).id;
  await changeStage(app, other.id, "try", "doing", { waitingOn: null, control: { runId: trialRun } }, { actor: "host" }, "按确认的方向逐个去试");
  // What the module owns in the queue: a trial another device sent, a finding's change with its next round and review.
  const queue = async (kind: "peer-trial" | "code" | "review", input: Record<string, unknown>, notBefore?: string) =>
    (await createRun(app, { kind, spaceId: "personal", userId: "owner", title: "模块关闭前排上的", input, notBefore })).id;
  const fix = await queue("code", { itemId: item.id, studyFindingId: "sf-example" });
  const nextRound = await queue("code", { continueFrom: fix });
  const cancelled = [await queue("peer-trial", {}), await queue("peer-trial", {}, later()), fix, nextRound, await queue("review", { codeRunId: nextRound }), await queue("code", { studyFindingId: "sf-example" }, later())];
  // Nothing else of these flows is left to the worker.
  await run(app.db, `update runs set status='done',finished_at=? where status='queued' and id not in (${[trialRun, ...cancelled].map(() => "?").join(",")})`, now(), trialRun, ...cancelled);
  const stored = async () => Object.fromEntries(await seqMap(tables, async t => [t, await all(app.db, `select * from ${t} order by 1`)]));
  const before = await stored();
  expect(before.study_directions).toHaveLength(1);
  app.db.close();
  writeHomeConfig(home, closed);
  // The worker is process-wide and starts only once: exercise its real restart path in a child.
  const script = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import { getStage } from "./src/loops/flows/store.ts";
    import "./src/kernel/agent/jobs.ts";
    import "./src/loops/flows/engine.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      for (const id of ${JSON.stringify(cancelled)}) {
        const r = await waitForRun(app, id);
        assert.equal(r.status, "cancelled", id);
        assert.equal(r.error, "模块 studies 已关闭");
      }
      const trial = await waitForRun(app, ${JSON.stringify(trialRun)});
      assert.notEqual(trial.status, "cancelled");
      const s = await getStage(app, ${JSON.stringify(other.id)}, "try");
      assert.equal(s.state, "blocked");
      assert.equal(s.note, "无法开始：研究功能不可用");
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 120000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);

  app = await testApp(home);
  let server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    // The old card lapses at start-up and cannot be answered any more.
    expect((await sweepStaleAsks(app)).module).toBe(1);
    expect(await getAsk(app, ask)).toMatchObject({ status: "cancelled", lapsedAs: "模块已关闭" });
    expect((await server.inject({ method: "POST", url: `/api/asks/${ask}/answer`, payload: { choice: 0 } })).statusCode).toBe(409);
    for (const handler of ["study-escalate", "study-next-round"]) {
      const card = await createAsk(app, { userId: "owner", runId: null, question: "示例", options: [{ label: "好" }], context: { handler, itemId: item.id } });
      await expect(answerAsk(app, card.id, { choice: 0, by: "owner" })).rejects.toMatchObject({ status: 409 });
      expect((await getAsk(app, card.id)).lapsedAs).toBe("模块已关闭");
    }
    expect((await getStage(app, item.id, "plan")).state).toBe("doing");
    // Tools, groups and routes are gone; the rest of the flows stays.
    const ctx = await peerToolContext(app, { userId: "owner", caller: "test", session: "closed-studies" }, null);
    for (const name of [...tools, "record_follow_trial"]) {
      expect(toolList().map(t => t.name)).not.toContain(name);
      expect((await callTool(ctx, name, {})).isError).toBe(true);
    }
    expect(TOOL_GROUPS.some(g => g.id === "study")).toBe(false);
    expect(loadRole("assistant", app).tools.filter(t => tools.includes(t))).toEqual([]);
    for (const key of Object.keys(rules)) {
      const [method, path] = key.split(" ") as ["GET" | "POST" | "PUT" | "DELETE", string];
      const url = path.replace(":id", item.id).replace(/:\w+/g, "x");
      expect(ROUTE_RULES[key]).toBeUndefined();
      expect(server.hasRoute({ method, url: path })).toBe(false);
      expect((await server.inject({ method, url, payload: method === "GET" ? undefined : {} })).statusCode).toBe(404);
    }
    expect((await server.inject(`/api/items/${item.id}/flow`)).statusCode).toBe(200);
    expect((await server.inject("/api/me")).json().modulesOff).toContain("studies");
    expect(__testHandlers.has("peer-trial")).toBe(false);
    expect(pullTables.some(t => tables.includes(t.name))).toBe(false);
    expect(pullTables.some(t => t.name === "item_stage_log")).toBe(true);
    expect(contextConsumers().some(c => consumers.includes(c.consumer.id))).toBe(false);
    expect(extensions("briefSections")).toEqual([]);
    // No handler for a trials stage: it is blocked, no run is made.
    const third = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "关着时开始的研究" }, "user");
    await startFlow(app, third.id, "trial-study", { actor: "owner", userId: "owner" });
    expect(await getStage(app, third.id, "try")).toMatchObject({ state: "blocked", note: "无法开始：研究功能不可用" });
    expect(await all(app.db, "select id from runs where kind='study-trial' and json_extract(input,'$.itemId')=?", third.id)).toEqual([]);
    // Running studies are not taken over by a follow-up while the module is off.
    const follows = () => all(app.db, "select id from long_tasks where source_kind='study' order by id");
    const followed = await follows();
    app.config.longTasks.auto.studies = true;
    await backfillStudyFollow(app);
    expect(await follows()).toEqual(followed);
    expect(await stored()).toEqual(before);
  } finally { await server.close(); app.db.close(); }

  writeHomeConfig(home, {});
  app = await testApp(home);
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect(await stored()).toEqual(before);
    const view = await server.inject(`/api/items/${item.id}/study`);
    expect(view.statusCode).toBe(200);
    expect(JSON.stringify(view.json())).toContain("核对退出码");
    expect(registeredRoutes.has("POST /api/peer/trial")).toBe(true);
    expect(ROUTE_RULES["POST /api/peer/trial"]).toBe("owner");
    expect(toolList().map(t => t.name)).toEqual(expect.arrayContaining([...tools, "record_follow_trial"]));
    expect(__testHandlers.has("peer-trial")).toBe(true);
    expect(pullTables.filter(t => tables.includes(t.name))).toEqual(studiesModule.pull!.tables);
    // A lapsed card stays lapsed: the owner asks again from the item page.
    expect((await getAsk(app, ask)).status).toBe("cancelled");
    expect(await one(app.db, "select status from runs where id=?", cancelled[0])).toEqual({ status: "cancelled" });
  } finally { await server.close(); app.db.close(); }
}, 240000);

it("命令行按数据目录的开关列研究工具，所有新文件可单独原生加载", async () => {
  const home = await testHome(closed);
  const env = { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], { env, windowsHide: true, encoding: "utf8", timeout: 120000 });
  const help = cli("tool", "help");
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).not.toMatch(/propose_directions|read_ledger|record_follow_trial/);
  const denied = cli("tool", "read_ledger", "item=示例");
  expect(denied.status).toBe(1);
  expect(denied.stdout + denied.stderr).toMatch(/没有这个工具/);
  writeHomeConfig(home, {});
  const restored = cli("tool", "help");
  expect(restored.status, restored.stderr).toBe(0);
  expect(restored.stdout).toContain("read_ledger");
  for (const file of ["module.ts", ...["data", "http", "hooks", "owned"].map(f => `module/${f}.ts`)]) {
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/loops/studies", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 240000);
