import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { callTool, toolList, type ToolContext } from "../../../src/agents/tools.ts";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import type { App } from "../../../src/core/app.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { loadRole } from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { roleFile, roleGroupOf, roleNames, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";
import { contextConsumers } from "../../../src/kernel/modules/context-registry.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { findProposalKind, listProposalKinds } from "../../../src/kernel/proposals/registry.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, submitProposal, sweepProposals } from "../../../src/kernel/proposals/service.ts";
import { pullTables } from "../../../src/kernel/peers/pull-data.ts";
import { defaultSchedule, ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { registeredRoutes, startServer } from "../../../src/app/http/server.ts";
import { memoryModule } from "../../../src/context/memory/module.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

const closed = { modules: { disabled: ["memory"] } };
const kinds = ["memory-review", "memory-organize", "dream"];
const roles = ["dreamer", "memory-reviewer", "memory-organizer"] as const;
const names = ["recall", "remember", "supersede", "forget", "review_memories", "list_memory_folders", "organize_memories"];
const consumers = ["memory-review", "memory-organize", "dream", "memory.digest-merge"];
const rules = {
  "GET /api/memories": { cap: "memories.view", at: "list" },
  "GET /api/memories/:id": { cap: "memories.view", at: "mem:p.id" },
  "POST /api/memories": { s: "memory.write", at: "b.space" },
  "POST /api/memories/:id/supersede": { s: "memory.write", at: "mem:p.id" },
  "PATCH /api/memories/:id": { s: "memory.write", at: "mem:p.id" },
  "PUT /api/memories/:id/asks": { s: "memory.write", at: "mem:p.id", visible: "memories.view" },
  "DELETE /api/memories/:id": { s: "memory.write", at: "mem:p.id" },
  "GET /api/memory-folders": { cap: "memories.view", at: "list" },
  "POST /api/memory-folders": { s: "memory.write", at: "b.space" },
  "PATCH /api/memory-folders": { s: "memory.write", at: "b.space" },
  "DELETE /api/memory-folders": { s: "memory.write", at: "q.space" },
  "POST /api/memory-folders/move": { s: "memory.write", at: "b.space" },
  "POST /api/memory-folders/organize": { s: "memory.write", at: "b.space" },
  "GET /api/memory-tags": { cap: "memories.view", at: "list" },
  "GET /api/memory-recall-stats": { g: "agents.manage" },
  "GET /api/shortcomings": { g: "agents.manage" },
  "GET /api/dream/status": { g: "agents.manage" },
  "GET /api/memory-quality": { g: "agents.manage" },
};
const commands = { "memories-stats": "按模型的记忆质量统计", rejections: "最近被写入检查拒绝的记忆" };
const server = (app: App) => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
const agent = (app: App): ToolContext => ({ app, runId: null, spaceId: "personal", spaces: null, userId: "owner", actor: "agent", tools: new Set(toolList().map(t => t.name)) });

afterEach(async () => {
  setModulesForTests(); syncModules({}); registeredRoutes.clear();
  await new Promise<void>(r => setImmediate(r));
});

it("全开保持记忆的接口规则、角色、工具、定时、拉取表与多设备命令", async () => {
  const app = testApp();
  const http = await server(app);
  try {
    expect(memoryModule.routes!.rules).toEqual(rules);
    expect(memoryModule.routes!.legacy).toEqual(Object.keys(rules));
    for (const [key, rule] of Object.entries(rules)) {
      expect(ROUTE_RULES[key]).toEqual(rule);
      expect(registeredRoutes.has(key)).toBe(true);
    }
    expect(TOOL_GROUPS.find(g => g.id === "memory")).toEqual({ id: "memory", capability: "memory.write", label: "记忆", doc: "memory", tools: names });
    for (const name of names) expect(toolList().find(t => t.name === name)?.module).toBe("memory");
    for (const role of roles) {
      expect(loadRole(role, app).name).toBe(role);
      expect(roleFile(role).pathname).toMatch(new RegExp(`context/memory/roles/${role}\\.md$`));
      expect(upkeepRoles.has(role)).toBe(true);
    }
    expect(roleGroupOf("dreamer")?.roles).toEqual(["skill-organizer", ...roles]);
    for (const kind of kinds) expect(__testHandlers.has(kind)).toBe(true);
    expect(kinds.map(id => defaultSchedule(id))).toEqual([
      { id: "memory-review", kind: "memory-review", cron: "20 * * * *", enabled: true, spaceId: null, config: {}, lastRunAt: null },
      { id: "memory-organize", kind: "memory-organize", cron: "50 */2 * * *", enabled: true, spaceId: null, config: {}, lastRunAt: null },
      { id: "dream", kind: "dream", cron: "30 3 * * *", enabled: true, spaceId: null, config: {}, lastRunAt: null },
    ]);
    const order = pullTables.map(t => t.name);
    expect(order.slice(order.indexOf("space_relation_declines"), order.indexOf("items") + 1)).toEqual(["space_relation_declines", "memory_folders", "memories", "items"]);
    expect(order.slice(order.indexOf("chat_settings"), order.indexOf("shadow_writes") + 1)).toEqual(["chat_settings", "memory_rejections", "shadow_writes"]);
    expect(pullTables.filter(t => ["memory_folders", "memories", "memory_rejections"].includes(t.name))).toEqual(memoryModule.pull!.tables);
    const listed = (await http.inject("/api/peer/commands")).json();
    for (const [command, description] of Object.entries(commands)) {
      expect(listed[command]).toBe(description);
      const result = await http.inject({ method: "POST", url: "/api/peer/exec", payload: { command, args: {} } });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json().result).toEqual([]);
    }
    expect(findProposalKind("memory.promote")?.promotions).toEqual([{ from: "personal", to: "space" }]);
  } finally { await http.close(); app.db.close(); }
}, 120000);

it("关闭撤下记忆入口而保留材料复核，再开恢复", async () => {
  const home = testHome();
  for (const config of [{}, closed, {}]) {
    writeHomeConfig(home, config);
    const app = testApp(home);
    const http = await server(app);
    const off = config === closed;
    try {
      for (const [key, rule] of Object.entries(rules)) {
        const [method, url] = key.split(" ") as ["GET" | "POST" | "PUT" | "PATCH" | "DELETE", string];
        expect(http.hasRoute({ method, url }), key).toBe(!off);
        expect(ROUTE_RULES[key]).toEqual(off ? undefined : rule);
        if (off) expect((await http.inject({ method, url: url.replace(":id", "m0000001"), payload: method === "GET" ? undefined : {} })).statusCode, key).toBe(404);
      }
      for (const name of names) expect(toolList().some(t => t.name === name), name).toBe(!off);
      expect(TOOL_GROUPS.some(g => g.id === "memory")).toBe(!off);
      expect(loadRole("assistant", app).tools.includes("recall")).toBe(!off);
      for (const role of roles) {
        expect(roleNames.includes(role)).toBe(!off);
        expect(upkeepRoles.has(role)).toBe(!off);
        if (off) expect(() => loadRole(role, app)).toThrow(/模块 memory 已关闭/);
      }
      for (const kind of kinds) expect(__testHandlers.has(kind)).toBe(!off);
      expect(contextConsumers().filter(c => c.owner === "memory").map(c => c.consumer.id).sort()).toEqual((off ? ["note-review"] : ["note-review", ...consumers]).sort());
      expect(listProposalKinds().some(k => k.id === "memory.promote")).toBe(!off);
      for (const command of Object.keys(commands)) {
        const response = await http.inject({ method: "POST", url: "/api/peer/exec", payload: { command, args: {} } });
        expect(response.statusCode).toBe(off ? 400 : 200);
      }
      expect(toolList().find(t => t.name === "review_notes")?.module).toBeUndefined();
      expect(toolList().some(t => t.name === "review_notes")).toBe(true);
      expect(loadRole("note-reviewer", app).tools).toContain("review_notes");
      expect(__testHandlers.has("note-review")).toBe(true);
      expect(__testHandlers.has("digest")).toBe(true);
      expect((await http.inject("/api/digest-jobs")).statusCode).toBe(200);
      expect((await http.inject("/api/peer/commands")).json()["digest-status"]).toBeTruthy();
      expect(pullTables.filter(t => ["memory_folders", "memories", "memory_rejections"].includes(t.name))).toEqual(memoryModule.pull!.tables);
      if (off) expect((await callTool(agent(app), "remember", { content: "项目 A 每周二发布。", kind: "fact", source_refs: [] })).isError).toBe(true);
    } finally { await http.close(); app.db.close(); }
  }
}, 120000);

it("关闭后三个定时不列不跑，库里改过的值在重开后保留，dream 原样排队", async () => {
  let app = testApp();
  const home = app.home;
  ensureDefaultSchedules(app);
  run(app.db, "update schedules set cron='5 2 * * *',enabled=0,config='{}',last_run_at='2026-12-01T00:00:00.000Z' where id in ('memory-review','memory-organize','dream')");
  const stored = () => all(app.db, "select * from schedules where id in ('memory-review','memory-organize','dream') order by id");
  const before = stored();
  app.db.close();
  for (const config of [closed, {}]) {
    writeHomeConfig(home, config); app = testApp(home);
    const http = await server(app);
    try {
      ensureDefaultSchedules(app);
      expect(stored()).toEqual(before);
      const listed = (await http.inject("/api/schedules")).json().schedules.map((s: { id: string }) => s.id);
      for (const id of kinds) {
        expect(listed.includes(id)).toBe(config !== closed);
        if (config === closed) {
          expect(defaultSchedule(id)).toBeUndefined();
          expect(triggerSchedule(app, id)).toBe(false);
          expect((await http.inject({ method: "POST", url: `/api/schedules/${id}/run` })).json()).toEqual({ ok: false });
          expect((await http.inject({ method: "PUT", url: `/api/schedules/${id}`, payload: { enabled: true } })).statusCode).toBe(404);
        }
      }
      if (config !== closed) {
        expect(triggerSchedule(app, "dream")).toBe(true);
        await expect.poll(() => all(app.db, "select kind,title,status,user_id,space_id from runs where kind='dream'")).toEqual([
          { kind: "dream", title: "整理记忆与页面", status: "queued", user_id: "owner", space_id: "personal" },
        ]);
      }
    } finally { await http.close(); app.db.close(); }
  }
}, 120000);

it("关闭保留等待决定的晋升和提问，再开后由原空间管理者处理", async () => {
  let app = testApp();
  const home = app.home;
  createUser(app, { id: "writer", name: "小王" }); createUser(app, { id: "lead", name: "小林" });
  createSpace(app, { id: "project-a", name: "项目 A" });
  addMember(app, "project-a", "writer", "editor"); addMember(app, "project-a", "lead", "manager");
  const source = remember(app, { spaceId: personalSpaceId("writer"), userId: "writer", kind: "preference", content: "答复先写结论，再列依据。", createdBy: "user" });
  const p = await submitProposal(app, { userId: "writer", runId: null }, { kind: "memory.promote", input: {
    source: `mem:${source.id}`, to: { level: "space", spaceId: "project-a" },
    content: { kind: "agreement", subject: "评审答复", content: "团队评审答复先写结论，再列依据。", sourceRefs: [], excerpt: { start: 0, end: source.content.length } },
  } });
  expect(openProposalAsk(app, p.ref)).toBeTruthy();
  const records = () => ({ proposals: all(app.db, "select * from proposals"), asks: all(app.db, "select * from asks") });
  const before = records();
  app.db.close(); writeHomeConfig(home, closed); app = testApp(home);
  try {
    expect((await listVisibleProposals(app, { userId: "writer", runId: null }, { limit: 10 })).entries).toEqual([]);
    await expect(decideProposal(app, { userId: "lead", runId: null }, p.ref, { action: "adopt", version: p.version })).rejects.toThrow(/已停用/);
    expect(sweepProposals(app, Date.now() + 30 * 86400_000)).toEqual({ rerouted: 0, reminded: 0, expired: 0, folded: 0 });
    expect(records()).toEqual(before);
  } finally { app.db.close(); }
  writeHomeConfig(home, {}); app = testApp(home);
  try {
    expect(records()).toEqual(before);
    const detail = await readProposalDetail(app, { userId: "lead", runId: null }, p.ref);
    expect(detail.proposal.decision).toEqual({ action: "space.manage", spaceId: "project-a" });
    const adopted = await decideProposal(app, { userId: "lead", runId: null }, p.ref, { action: "adopt", version: p.version });
    expect(adopted.state).toBe("applied");
  } finally { app.db.close(); }
}, 120000);

it("记忆清单及部件可分别原生加载", () => {
  for (const file of ["module.ts", ...["data", "http", "hooks"].map(f => `module/${f}.ts`)]) {
    const native = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(resolve("src/context/memory", file)).href)})`],
      { windowsHide: true, encoding: "utf8", timeout: 120000 });
    expect(native.status, `${file}: ${native.error?.message ?? native.stderr}`).toBe(0);
  }
}, 120000);
