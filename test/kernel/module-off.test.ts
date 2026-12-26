import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { boot } from "../../src/main.ts";
import { testApp, testHome } from "../helpers.ts";
import { listRoleStates, roleTools } from "../../src/kernel/agent/prompt/builtin-roles.ts";
import { loadRole } from "../../src/kernel/agent/run/runner.ts";
import { answerAsk, createAsk, getAsk } from "../../src/kernel/asks/asks.ts";
import { createRun, stopWorker, waitForRun } from "../../src/kernel/agent/run/runs.ts";
import { listAgentSpecs, readAgentSpec, readRaw, findAgentSpec, saveAgentSpec, deleteAgentSpec, saveRaw } from "../../src/kernel/agent/prompt/specs.ts";
import { CODE_STARTERS, CORE_TOOLS, ROLE_TOOLS, TOOL_GROUPS } from "../../src/agents/tool-help.ts";
import { toolList } from "../../src/agents/tools.ts";
import { REVIEW_TOOLS } from "../../src/loops/coding/review/review.ts";
import { capabilityCatalog } from "../../src/kernel/identity/capabilities.ts";
import { ROUTE_RULES } from "../../src/kernel/identity/routes.ts";
import { all, one } from "../../src/core/db.ts";
import { pullTables } from "../../src/kernel/peers/pull-data.ts";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { findPlugin, isBuiltinPlugin, loadPlugins, readPluginManifests, setPluginEnabled } from "../../src/kernel/modules/plugins/registry.ts";
import { registeredRoutes, startServer } from "../../src/app/http/server.ts";

const closed = { modules: { disabled: ["uidesign", "mocks"] } };
const design = /^(uidesign_|figma_canvas_)/;
const name = "uidesign-assistant";
const local = (home: string) => ({ ...process.env, OMEM_URL: "", OMEM_TOKEN: "", OMEM_HOME: home });

it("先交简报和原型，再关着启动，旧卡和排队任务不能唤起模块，自定义档案重开后恢复", async () => {
  const home = await testHome({ agents: { default: "fake", profiles: [
    { id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "uidesign-proto" } },
  ] } });
  const prepared = spawnSync(process.execPath, ["test/kernel/module-off-native.ts", home],
    { windowsHide: true, env: local(home), encoding: "utf8", timeout: 90000 });
  expect(prepared.status, prepared.error?.message ?? prepared.stderr + prepared.stdout).toBe(0);
  const { app, server } = await boot(home, { port: 0, host: "127.0.0.1", quiet: true, background: false });
  try {
    expect(findPlugin("uidesign")).toBeNull();
    expect(isBuiltinPlugin("uidesign")).toBe(true);
    expect(readPluginManifests(app).filter(m => m.id === "uidesign")).toHaveLength(1);
    expect(listAgentSpecs(app, { includeDrafts: true }).some(s => s.plugin === "uidesign")).toBe(false);
    expect(findAgentSpec(app, name)).toBeNull();
    expect(() => readAgentSpec(app, name)).toThrow(/模块 uidesign 已关闭/);
    expect(() => readRaw(app, "agent", name)).toThrow(/模块 uidesign 已关闭/);
    expect(() => saveAgentSpec(app, { name, description: "同名", prompt: "另一个档案" })).toThrow(/先打开模块/);
    expect(() => saveRaw(app, "agent", name, "---\ndescription: 同名\n---\n覆盖")).toThrow(/先打开模块/);
    expect(() => deleteAgentSpec(app, name)).toThrow(/先打开模块/);
    expect(listRoleStates(app).some(r => r.name === "assistant")).toBe(true);
    expect(roleTools(app, "assistant")).toBeDefined();
    for (const names of [toolList().map(t => t.name), ...[CORE_TOOLS, ROLE_TOOLS, CODE_STARTERS, REVIEW_TOOLS], loadRole("assistant", app).tools])
      expect([...names].filter(n => design.test(n))).toEqual([]);
    expect(TOOL_GROUPS.map(g => g.id).filter(n => /^(uidesign|figma-canvas)/.test(n))).toEqual([]);
    expect((await capabilityCatalog(app)).some(c => c.key.startsWith("uidesign."))).toBe(false);
    expect((await server.inject("/api/modules")).json().map((m: { id: string }) => m.id)).not.toContain("uidesign");
    expect((await server.inject("/api/me")).json().modulesOff).toContain("uidesign");
    expect((await server.inject("/api/uidesign/briefs")).statusCode).toBe(404);
    expect(Object.keys(ROUTE_RULES).some(k => k.includes("/api/uidesign/"))).toBe(false);
    const urls = new Set([...registeredRoutes].map(k => k.split(" ")[1]));
    expect(Object.keys(ROUTE_RULES).filter(k => k.startsWith("* ") ? !urls.has(k.slice(2)) : !registeredRoutes.has(k))).toEqual([]);
    expect([...registeredRoutes].filter(k => !/^(HEAD|OPTIONS) /.test(k) && !ROUTE_RULES[k] && !ROUTE_RULES["* " + k.split(" ")[1]])).toEqual([]);

    const brief = async () => (await one<{ ask_id: string }>(app.db, "select * from uidesign_briefs where space_id = ?", "shop"))!;
    const before = await brief();
    const runs = async () => (await all<{ id: string; input: string }>(app.db, "select id, input from runs where kind = 'agent' order by id")).filter(r => JSON.parse(r.input).uidesignProto);
    const original = await runs();
    expect(original).toHaveLength(2);
    expect(await waitForRun(app, original[1].id)).toMatchObject({ status: "cancelled", error: "模块 uidesign 已关闭" });
    expect(await getAsk(app, before.ask_id)).toMatchObject({ status: "cancelled", lapsedAs: "模块已关闭" });
    const reply = await server.inject({ method: "POST", url: "/api/asks/" + before.ask_id + "/answer", payload: { choice: 0 } });
    expect(reply.statusCode).toBe(409);
    expect(await brief()).toEqual(before);
    expect(await runs()).toEqual(original);
    const later = await createAsk(app, { userId: "owner", runId: null, question: "确认版本", context: { handler: "uidesign-proto-confirm" } });
    await expect(answerAsk(app, later.id, { choice: 0, by: "owner" })).rejects.toMatchObject({ status: 409 });
    expect((await getAsk(app, later.id)).lapsedAs).toBe("模块已关闭");
    const queue = async (kind: "agent" | "code" | "review", input: Record<string, unknown>) =>
      (await createRun(app, { kind, spaceId: "shop", userId: "owner", title: "模块关闭后", input })).id;
    const first = await queue("code", { uidesignFix: { paths: ["src/**"] } });
    const next = await queue("code", { continueFrom: first });
    for (const id of [first, next, await queue("review", { codeRunId: next }), await queue("agent", { uidesignProto: "example" })])
      expect(await waitForRun(app, id)).toMatchObject({ status: "cancelled", error: "模块 uidesign 已关闭" });
    expect((await waitForRun(app, await queue("agent", { spec: name, task: "测试" }))).error).toMatch(/模块 uidesign 已关闭/);
    syncModules({});
    await loadPlugins(app, undefined, m => m.id === "uidesign");
    expect(readAgentSpec(app, name).prompt).toBe("先问清楚退款在哪一步。");
    expect(loadRole("assistant", app).tools).toContain("uidesign_lint");
    expect(REVIEW_TOOLS).toContain("uidesign_lint");
    expect((await getAsk(app, before.ask_id)).status).toBe("cancelled");
    await setPluginEnabled(app, "uidesign", false);
    expect(findAgentSpec(app, name)).toBeNull();
    await setPluginEnabled(app, "uidesign", true);
    expect(readAgentSpec(app, name).prompt).toBe("先问清楚退款在哪一步。");
  } finally {
    stopWorker();
    await server.close();
    app.db.close();
    syncModules({});
  }
}, 150000);

it("关闭 Mock 后旧地址和权限规则一起撤下，拉取的表仍然保留", async () => {
  const app = await testApp(await testHome(closed));
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    for (const url of ["/api/browser/site", "/api/mocks", "/api/mocks/example"]) expect((await server.inject(url)).statusCode).toBe(404);
    expect(Object.keys(ROUTE_RULES).filter(k => /\/api\/(mocks|browser\/site|spaces\/:id\/sites)/.test(k))).toEqual([]);
    expect(pullTables.map(t => t.name)).toEqual(expect.arrayContaining(["mock_sets", "mock_set_revisions"]));
  } finally { await server.close(); app.db.close(); syncModules({}); }
}, 60000);

it("本地命令行和 MCP 都按数据目录里的开关列工具", async () => {
  const home = await testHome(closed);
  const env = local(home);
  const cli = (...args: string[]) => spawnSync(process.execPath, ["src/cli.ts", ...args], { env, windowsHide: true, encoding: "utf8", timeout: 45000 });
  const help = cli("tool", "help");
  expect(help.status, help.stderr).toBe(0);
  expect(help.stdout).not.toContain("uidesign");
  const tool = cli("tool", "uidesign_lint");
  expect(tool.status).toBe(1);
  expect(tool.stdout + tool.stderr).toMatch(/没有这个工具/);
  const lint = cli("uidesign", "lint");
  expect(lint.status).toBe(1);
  expect(lint.stdout + lint.stderr).toMatch(/模块.*已关闭/);
  const client = new Client({ name: "test", version: "0" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["src/cli.ts", "mcp"], env }));
    const names = (await client.listTools()).tools.map(t => t.name);
    expect(names).toContain("search");
    expect(names.filter(n => design.test(n))).toEqual([]);
  } finally { await client.close(); }
}, 180000);
