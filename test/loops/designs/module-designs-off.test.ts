import { seqMap } from "../../../src/core/seq.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import YAML from "yaml";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { CORE_TOOLS, ROLE_TOOLS, TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { roleGroupOf, roleNames } from "../../../src/core/config.ts";
import { all, one, run, dbTurn } from "../../../src/core/db.ts";
import { git } from "../../../src/core/git.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { OWNER } from "../../../src/core/users.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { loadRole, prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { runKinds } from "../../../src/kernel/agent/run/run-kinds.ts";
import { __testHandlers, createRun, getRun, setRunOutput, type Run, type RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import "../../../src/kernel/agent/jobs.ts";
import { answerAsk, createAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { sweepStaleAsks } from "../../../src/kernel/asks/ask-expiry.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { extensions } from "../../../src/kernel/modules/extension-points.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { runCodeTask } from "../../../src/loops/coding/code.ts";
import { codeDesigns } from "../../../src/loops/coding/extension-points.ts";
import { codeChainFor } from "../../../src/loops/coding/tasks/code-chain.ts";
import { codeWork } from "../../../src/loops/coding/tasks/code-works.ts";
import { designsModule } from "../../../src/loops/designs/module.ts";
import { createDesign, designForWork, submitRevision } from "../../../src/loops/designs/store.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../src/loops/flows/engine.ts";
import { getStage } from "../../../src/loops/flows/store.ts";
// Loaded up front: asking for a design's confirmation refreshes a follow-up's card through them, in the background.
import "../../../src/loops/supervise/supervisor-code.ts";
import "../../../src/loops/supervise/supervisor-report.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["designs"] } };
const groupTools = ["read_design", "assess_design", "settle_design"];
const tools = [...groupTools, "submit_design"];
const rules = {
  "GET /api/designs": { cap: "designs.view", at: "list" },
  "GET /api/designs/:id": { cap: "designs.view", at: "design:p.id" },
  "GET /api/designs/:id/diff": { cap: "designs.view", at: "design:p.id" },
  "POST /api/designs": "self",
  "POST /api/designs/:id/decide": "self",
  "POST /api/designs/:id/concerns/:cid": "self",
};
const tables = ["designs", "design_revisions"];
const consumers = ["design", "designs.store"];
const reply = { text: "改好了", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
const change = { decisions: [{ kind: "change", title: "金额在订单行上算", reqs: [], fields: {
  behavior: { brief: "页面合计 → 订单行计算", table: { head: ["情况", "结果"], rows: [["部分发货", "按行计算"]] } },
  where: { brief: "app.ts" }, callers: { brief: "页面" }, migration: { brief: "不涉及" },
} }] };
type App = Awaited<ReturnType<typeof testApp>>;
const settle = async () => { for (let i = 0; i < 3; i++) await new Promise<void>(r => setImmediate(r)); };

afterEach(async () => {
  vi.restoreAllMocks();
  syncModules({});
  await new Promise<void>(r => setImmediate(r));
});

/** A repository space with one commit, a conversation the delegations report to, and the fake Agent. */
async function workspace(app: App) {
  app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60_000 });
  app.config.agents.default = "fake";
  const dir = join(app.home, "repo");
  mkdirSync(dir);
  git(dir, ["init", "-q", "-b", "main"]);
  writeFileSync(join(dir, "app.ts"), "export const value = 1;\n");
  git(dir, ["add", "."]);
  git(dir, ["-c", "user.name=Example", "-c", "user.email=example@example.com", "commit", "-qm", "初始代码"]);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "repo", rootPath: dir });
  const t = await createThread(app, { channel: "web", spaceId: "project-a", userId: OWNER });
  const ask = await dbTurn(async () => {
    const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId: "project-a", title: "交办", input: { conversationId: t.id } });
    await run(app.db, "update runs set status='done', finished_at=? where id=?", new Date().toISOString(), ask.id);
    return ask;
  });
  return ask;
}

/** A delegation's first round, the way the worker runs it, the settings wanting a design first. */
async function delegation(app: App, ask: Run, title: string) {
  const r = await createRun(app, { userId: "owner", kind: "code", spaceId: "project-a", title, parentId: ask.id,
    input: { task: title, repos: ["project-a"], taskMode: false, preCheck: false, design: "always" } });
  await codeChainFor(app, r);
  return r;
}
const round = async (app: App, r: Run) => {
  const ctx: RunContext = { app, run: await getRun(app, r.id), signal: new AbortController().signal, event() {}, output: data => setRunOutput(app, r.id, data) };
  return runCodeTask(ctx);
};

/** The coder's turns as a run would get them (tools, role text), without an Agent. */
function coderTurns() {
  const turns: { role: string; tools: Set<string>; system: string; task: string }[] = [];
  vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    const prepared = await prepareRun(app, { ...input, actor: { role: input.role! } });
    turns.push({ role: input.role!, tools: prepared.tools, system: prepared.system, task: input.task });
    return reply as Awaited<ReturnType<typeof runner.runRole>>;
  });
  return turns;
}

it("全开时方案的分组、工具、交结果标记、角色、接口、运行种类、拉取顺序、消费者和扩展点照旧，没走方案的编码能交变更说明", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    expect(designsModule.adopts).toEqual({ roles: ["tech-designer"], runKinds: ["design"] });
    expect(designsModule.askHandlers).toEqual(["design-confirm"]);
    expect(designsModule.runInputKeys).toBeUndefined();
    expect(TOOL_GROUPS.find(g => g.id === "design")).toEqual({ id: "design", capability: "owner", label: "方案：读、评估别人的方案、确认", doc: "code", tools: groupTools });
    expect(TOOL_GROUPS.find(g => g.id === "code-handin")?.tools).toContain("submit_design");
    for (const name of tools) expect(toolList().find(t => t.name === name)?.module).toBe("designs");
    expect(ROLE_TOOLS).toContain("submit_design");
    expect(CORE_TOOLS.has("submit_design")).toBe(true);
    expect(loadRole("assistant", app).tools).toEqual(expect.arrayContaining(groupTools));
    expect(loadRole("tech-designer", app).tools).toEqual(expect.arrayContaining(["read_design", "submit_design"]));
    expect(roleNames).toContain("tech-designer");
    expect(roleGroupOf("tech-designer")?.id).toBe("code");
    expect(designsModule.routes!.rules).toEqual(rules);
    expect(designsModule.routes!.legacy).toEqual(["GET /api/designs", "POST /api/designs"]);
    for (const [key, rule] of Object.entries(rules)) {
      expect(ROUTE_RULES[key]).toEqual(rule);
      expect(registeredRoutes.has(key)).toBe(true);
    }
    expect((await server.inject("/api/designs")).statusCode).toBe(200);
    expect((runKinds as readonly string[]).includes("design")).toBe(false);
    expect(__testHandlers.has("design")).toBe(true);
    const order = pullTables.map(t => t.name);
    expect(order.slice(order.indexOf("voice_sessions"), order.indexOf("voice_sessions") + 4)).toEqual(["voice_sessions", ...tables, "item_events"]);
    expect(pullTables.filter(t => tables.includes(t.name))).toEqual(designsModule.pull!.tables);
    const found = contextConsumers().filter(c => consumers.includes(c.consumer.id));
    expect(found.map(c => [c.consumer.id, c.owner])).toEqual(consumers.map(id => [id, "designs"]));
    expect(extensions("codeDesigns")).toHaveLength(1);
    expect(extensions("flowObjectKinds").map(k => k.kind)).toContain("design");
    expect(extensions("flowObjectStages").map(k => k.kind)).toEqual(["design"]);
    // A delegation told not to write one: the coder may describe its change (submit_design and the role's section on it).
    const ask = await workspace(app);
    const r = await delegation(app, ask, "调整功能");
    await run(app.db, "update runs set input=json_set(input,'$.design','never') where id=?", r.id);
    const turns = coderTurns();
    expect((await round(app, r)).verdict).toBe("no-changes");
    expect(turns.map(t => t.role)).toEqual(["coder"]);
    expect(turns[0].tools.has("submit_design")).toBe(true);
    expect(turns[0].system).toContain("`submit_design` 交一份变更说明");
    expect(await designForWork(app, r.id)).toMatchObject({ origin: "derived", revision: 0 });
  } finally { await server.close(); app.db.close(); }
}, 120000);

it("关着重启：旧确认卡失效、排队的评估取消，直接编码照常（不写方案、不交变更说明），等方案的交办能直接改，再开数据原样恢复", async () => {
  let app = await testApp();
  const home = app.home;
  const ask = await workspace(app);
  // A delegation whose design waits on the owner's card, and someone else's design waiting to be assessed.
  const waiting = await delegation(app, ask, "调整金额");
  const own = await createDesign(app, { userId: "owner", spaceId: "project-a", title: "调整金额", origin: "own", workId: waiting.id });
  await submitRevision(app, own.id, change);
  vi.spyOn(runner, "runRole").mockResolvedValue(reply as Awaited<ReturnType<typeof runner.runRole>>);
  expect((await round(app, waiting)).verdict).toBe("awaiting-design");
  await run(app.db, "update runs set status='done', finished_at=? where id=?", new Date().toISOString(), waiting.id);
  const card = (await listAsks(app, { status: "pending" })).find(a => a.handler === "design-confirm" && a.runId === waiting.id)!;
  expect(card).toBeTruthy();
  const external = await createDesign(app, { userId: "owner", spaceId: "project-a", title: "示例方案", origin: "external", author: "小王" });
  const assessment = (await createRun(app, { kind: "design", spaceId: "project-a", userId: "owner", title: "评估方案：示例方案", input: { designId: external.id, mode: "assess", readSpaces: ["project-a"] } })).id;
  // Nothing else is left to the worker.
  await run(app.db, "update runs set status='done',finished_at=? where status='queued' and id<>?", new Date().toISOString(), assessment);
  const stored = async () => Object.fromEntries(await seqMap(tables, async t => [t, await all(app.db, `select * from ${t} order by 1, 2`)]));
  const before = await stored();
  expect(before.designs).toHaveLength(2);
  await settle();
  app.db.close();
  writeHomeConfig(home, closed);
  // The worker is process-wide and starts only once: exercise its real restart path in a child.
  const script = `
    import assert from "node:assert/strict";
    import { openHome } from "./test/helpers.ts";
    import { startWorker, stopWorker, waitForRun } from "./src/kernel/agent/run/runs.ts";
    import "./src/kernel/agent/jobs.ts";
    const app = await openHome(${JSON.stringify(home)});
    try {
      await startWorker(app);
      const r = await waitForRun(app, ${JSON.stringify(assessment)});
      assert.equal(r.status, "cancelled");
      assert.equal(r.error, "模块 designs 已关闭");
    } finally { stopWorker(); app.db.close(); }
  `;
  const worker = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8", timeout: 120000 });
  expect(worker.status, worker.error?.message ?? worker.stderr + worker.stdout).toBe(0);

  app = await testApp(home);
  let server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    // The old card lapses at start-up and cannot be answered any more; the delegation still waits where it was.
    expect((await sweepStaleAsks(app)).module).toBe(1);
    expect(await getAsk(app, card.id)).toMatchObject({ status: "cancelled", lapsedAs: "模块已关闭" });
    expect((await server.inject({ method: "POST", url: `/api/asks/${card.id}/answer`, payload: { choice: 0 } })).statusCode).toBe(409);
    const later = await createAsk(app, { userId: "owner", runId: null, question: "示例", options: [{ label: "通过" }], context: { handler: "design-confirm", designId: own.id, rootId: waiting.id } });
    await expect(answerAsk(app, later.id, { choice: 0, by: "owner" })).rejects.toMatchObject({ status: 409 });
    expect((await getAsk(app, later.id)).lapsedAs).toBe("模块已关闭");
    expect((await getRun(app, waiting.id)).output.verdict).toBe("awaiting-design");
    // Tools, groups, the hand-in mark, the role and routes are gone; the rest of coding stays.
    const ctx: ToolContext = { app, runId: ask.id, spaceId: "project-a", spaces: ["project-a", "personal"], tools: null, actor: "agent", userId: OWNER };
    for (const name of tools) {
      expect(toolList().map(t => t.name)).not.toContain(name);
      expect((await callTool(ctx, name, {})).isError).toBe(true);
    }
    expect(TOOL_GROUPS.some(g => g.id === "design")).toBe(false);
    expect(ROLE_TOOLS).not.toContain("submit_design");
    expect(CORE_TOOLS.has("submit_design")).toBe(false);
    expect(loadRole("assistant", app).tools.filter(t => tools.includes(t))).toEqual([]);
    expect(() => loadRole("tech-designer", app)).toThrow(/模块 designs 已关闭/);
    expect(roleNames).not.toContain("tech-designer");
    expect(roleGroupOf("tech-designer")).toBeUndefined();
    for (const key of Object.keys(rules)) {
      const [method, path] = key.split(" ") as ["GET" | "POST", string];
      expect(ROUTE_RULES[key]).toBeUndefined();
      expect(server.hasRoute({ method, url: path })).toBe(false);
      expect((await server.inject({ method, url: path.replace(/:\w+/g, own.id), payload: method === "GET" ? undefined : {} })).statusCode).toBe(404);
    }
    expect((await server.inject(`/api/runs/${waiting.id}`)).statusCode).toBe(200);
    expect((await server.inject("/api/me")).json().modulesOff).toContain("designs");
    expect(__testHandlers.has("design")).toBe(false);
    expect(pullTables.some(t => tables.includes(t.name))).toBe(false);
    expect(pullTables.some(t => t.name === "voice_sessions")).toBe(true);
    expect(contextConsumers().some(c => consumers.includes(c.consumer.id))).toBe(false);
    expect(extensions("codeDesigns")).toEqual([]);
    expect(extensions("flowObjectKinds").some(k => k.kind === "design")).toBe(false);
    expect(await codeDesigns().detail(app, waiting.id)).toBeNull();
    // A flow stage that makes a design is blocked, and none is made.
    const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "watch", title: "关着时开始的方案" }, "user");
    await saveFlow(app, YAML.stringify({ id: "design-flow", name: "示例方案", stages: [{ id: "write", name: "写方案", by: { object: "design" } }, { id: "check", name: "核对", by: "owner" }] }), "user");
    await startFlow(app, item.id, "design-flow", { actor: "owner", userId: "owner" });
    expect(await getStage(app, item.id, "write")).toMatchObject({ state: "blocked" });
    expect((await getStage(app, item.id, "write")).note).toContain("方案功能不可用");
    expect(await stored()).toEqual(before);

    // Coding goes on without designs: a delegation that wants one first codes at once, with neither a design nor a change description.
    vi.restoreAllMocks();
    const turns = coderTurns();
    const fresh = await delegation(app, ask, "调整功能");
    expect((await round(app, fresh)).verdict).toBe("no-changes");
    expect(turns.map(t => t.role)).toEqual(["coder"]);
    expect(turns[0].task).not.toContain("## 方案");
    expect(turns[0].tools.has("submit_design")).toBe(false);
    expect(turns[0].tools.has("finish_task") || turns[0].tools.has("report_tests")).toBe(true);
    expect(turns[0].system).not.toContain("submit_design");
    expect(await designForWork(app, fresh.id)).toBeNull();
    expect((await codeWork(app, fresh.id))!.design).toBeNull();
    expect(await stored()).toEqual(before);
    // The delegation that waited goes on to code without its design when the owner says so (the design stays, for reference).
    const said = await callTool(ctx, "continue_code_run", { run_id: waiting.id, task: "不等方案了，直接改" });
    expect(said.isError, said.text).toBe(false);
    expect(said.text).toContain("不再等方案确认");
    expect(await getRun(app, waiting.id)).toMatchObject({ status: "queued" });
    expect(await designForWork(app, waiting.id)).toBeNull();
    expect((await round(app, await getRun(app, waiting.id))).verdict).toBe("no-changes");
    expect(turns.map(t => t.role)).toEqual(["coder", "coder"]);
    expect(turns[1].task).toContain("不等方案了，直接改");
    expect(turns[1].tools.has("submit_design")).toBe(false);
    await run(app.db, "update runs set status='done', finished_at=? where id in (?, ?)", new Date().toISOString(), waiting.id, fresh.id);
    const after = await stored();
    expect(after.design_revisions).toEqual(before.design_revisions);
    expect(after.designs.map(d => ({ ...(d as object), work_id: null, updated_at: null }))).toEqual(before.designs.map(d => ({ ...(d as object), work_id: null, updated_at: null })));
    expect(await one(app.db, "select work_id from designs where id=?", own.id)).toEqual({ work_id: null });

    writeHomeConfig(home, {});
    await server.close(); app.db.close();
    app = await testApp(home);
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    expect(await stored()).toEqual(after);
    const view = await server.inject(`/api/designs/${own.id}`);
    expect(view.statusCode).toBe(200);
    expect(view.json()).toMatchObject({ id: own.id, title: "调整金额", revision: 1 });
    expect((await server.inject("/api/designs")).json().designs.map((d: { id: string }) => d.id).sort()).toEqual([own.id, external.id].sort());
    for (const [key, rule] of Object.entries(rules)) {
      expect(ROUTE_RULES[key]).toEqual(rule);
      expect(registeredRoutes.has(key)).toBe(true);
    }
    expect(toolList().map(t => t.name)).toEqual(expect.arrayContaining(tools));
    expect(ROLE_TOOLS).toContain("submit_design");
    expect(loadRole("tech-designer", app).name).toBe("tech-designer");
    expect(__testHandlers.has("design")).toBe(true);
    expect(pullTables.filter(t => tables.includes(t.name))).toEqual(designsModule.pull!.tables);
    expect(extensions("codeDesigns")).toHaveLength(1);
    // A lapsed card stays lapsed and a cancelled assessment cancelled: the owner starts them again.
    expect((await getAsk(app, card.id)).status).toBe("cancelled");
    expect(await getRun(app, assessment)).toMatchObject({ status: "cancelled", error: "模块 designs 已关闭" });
  } finally { await server.close(); app.db.close(); }
}, 240000);

it("命令行按数据目录的开关列方案工具，所有新文件可单独原生加载", async () => {
  const home = await testHome(closed);
  const env = { ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], { env, windowsHide: true, encoding: "utf8", timeout: 120000 });
  const help = cli("tool", "help");
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).not.toMatch(/read_design|assess_design|settle_design|submit_design/);
  const denied = cli("tool", "read_design", "design_id=示例");
  expect(denied.status).toBe(1);
  expect(denied.stdout + denied.stderr).toMatch(/没有这个工具/);
  writeHomeConfig(home, {});
  const restored = cli("tool", "help");
  expect(restored.status, restored.stderr).toBe(0);
  expect(restored.stdout).toContain("read_design");
  for (const file of ["module.ts", ...["data", "http", "owned"].map(f => `module/${f}.ts`)]) {
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/loops/designs", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 240000);
