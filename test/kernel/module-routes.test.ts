import { afterEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { testApp, testHome } from "../helpers.ts";
import { callTool } from "../../src/agents/tools.ts";
import { addTask, getTask, updateTask } from "../../src/loops/coding/tasks/code-tasks.ts";
import { createRun, stopWorker } from "../../src/kernel/agent/run/runs.ts";
import { capabilityCatalog, capabilityAccess, isCapability } from "../../src/kernel/identity/capabilities.ts";
import { can, saveRole } from "../../src/kernel/identity/permissions.ts";
import { modulePublicRoutes, ROUTE_RULES } from "../../src/kernel/identity/routes.ts";
import { one, run, dbTurn } from "../../src/core/db.ts";
import { createApiToken, createUser } from "../../src/core/users.ts";
import { extensions, modules, setModulesForTests, syncModules } from "../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../src/kernel/modules/manifest.ts";
import type {} from "../../src/kernel/tools/module-hooks.ts";
import { fixRunTool } from "../../src/loops/uidesign/fix-runs.ts";
import { boot } from "../../src/main.ts";
import { registeredRoutes, startServer } from "../../src/app/http/server.ts";

declare module "../../src/kernel/identity/capabilities.ts" {
  interface ModuleCapabilities { "sample.use": true }
}

const builtin = modules();
afterEach(() => { setModulesForTests(); syncModules({}); });

describe("模块的权限、接口和工具扩展", () => {
  it.each(["./src/kernel/modules/host.ts", "./src/kernel/identity/capabilities.ts", "./src/kernel/agent/prompt/builtin-roles.ts", "./src/kernel/agent/run/runner.ts", "./src/main.ts"])("原生 Node 从 %s 入口加载时首次同步没有初始化环", (entry) => {
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(entry)}); console.log('loaded')`], { encoding: "utf8", windowsHide: true, timeout: 30_000 }).trim()).toBe("loaded");
  });
  it("假模块开着能用，关闭时撤掉三样且保留授权行，再打开恢复", async () => {
    const app = await testApp();
    app.config.token = "test-token";
    await createUser(app, { id: "member-test", name: "测试成员" });
    const token = await createApiToken(app, "member-test", "test");
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,revoked,created_by,created_at,updated_at) values(?,?,'global','','allow',0,'test',?,?)", "member-test", "sample.use", new Date().toISOString(), new Date().toISOString());
    let hold = true;
    const check = vi.fn(async () => hold ? { hold: true as const, text: "请修正测试项" } : { hold: false as const, note: "测试检查说明", reply: "测试检查通过" });
    const fake: ModuleManifest = {
      id: "sample", label: "测试模块", description: "用于模块开关验收",
      capabilities: { "sample.use": ["global", "使用测试模块", "测试权限"] },
      routes: { rules: { "GET /api/sample/ping": "public" }, register(server) { server.get("/api/sample/ping", async () => ({ ok: true })); } },
      extends: { finishChecks: [check] },
    };
    setModulesForTests([...builtin, fake]);
    syncModules({});
    const round = await dbTurn(async () => {
      const round = await createRun(app, { userId: "owner", kind: "code", spaceId: "personal", title: "测试交办", input: { taskMode: true } });
      await run(app.db, "update runs set status='running' where id=?", round.id);
      return round;
    });
    const task = await addTask(app, round.id, { title: "测试修改项", kind: "build" }, "coder");
    const ctx = { app, spaceId: "personal", spaces: null, actor: "agent" as const, role: "coder" as const, runId: round.id, userId: "owner", tools: new Set(["finish_task"]) };
    const finish = async () => {
      await updateTask(app, round.id, task.seq, { state: "coding", coderRun: round.id });
      return callTool(ctx, "finish_task", { task: task.seq, summary: "测试交付" });
    };
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      expect(isCapability("sample.use")).toBe(true);
      expect((await capabilityCatalog(app)).some((c) => c.key === "sample.use")).toBe(true);
      expect(await can(app, "member-test", "sample.use")).toBe(true);
      expect(await can(app, "owner", "sample.use")).toBe(true);
      await saveRole(app, { id: "sample-role", name: "测试角色", scope: "global", permissions: ["sample.use"] });
      server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
      expect((await server.inject("/api/sample/ping")).json()).toEqual({ ok: true });
      expect((await server.inject({ method: "HEAD", url: "/api/sample/ping" })).statusCode).toBe(200);
      expect((await server.inject("/api/modules")).statusCode).toBe(401);
      expect((await server.inject({ url: "/api/modules", headers: { authorization: `Bearer ${token}` } })).json()).toContainEqual({ id: "sample", label: "测试模块", description: "用于模块开关验收" });
      expect((await finish()).text).toContain("请修正测试项");
      expect((await getTask(app, round.id, task.seq)).state).toBe("coding");
      hold = false;
      expect((await finish()).text).toContain("测试检查通过");
      expect((await getTask(app, round.id, task.seq)).notes.some((n) => n.text === "测试检查说明")).toBe(true);
      await server.close(); server = undefined;

      syncModules({ modules: { disabled: ["sample"] } });
      expect(isCapability("sample.use")).toBe(false);
      expect((await capabilityCatalog(app)).some((c) => c.key === "sample.use")).toBe(false);
      expect(await can(app, "member-test", "sample.use")).toBe(false);
      expect(await can(app, "owner", "sample.use")).toBe(false);
      expect(await can(app, "owner", "ask.send")).toBe(true);
      expect((await capabilityAccess(app, "owner")).source("sample.use")).toBeNull();
      expect(ROUTE_RULES["GET /api/sample/ping"]).toBeUndefined();
      expect(modulePublicRoutes.has("GET /api/sample/ping")).toBe(false);
      expect(extensions("finishChecks")).not.toContain(check);
      check.mockClear();
      expect((await finish()).isError).toBeFalsy();
      expect(check).not.toHaveBeenCalled();
      expect(await one(app.db, "select effect from member_capability_overrides where user_id=? and capability=?", "member-test", "sample.use")).toEqual({ effect: "allow" });
      server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
      expect((await server.inject({ url: "/api/sample/ping", headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(404);
      expect((await server.inject({ url: "/api/modules", headers: { authorization: `Bearer ${token}` } })).json().some((m: { id: string }) => m.id === "sample")).toBe(false);
      expect((await saveRole(app, { id: "sample-role", name: "改名后的测试角色", scope: "global", permissions: ["sample.use"] })).permissions).toEqual(["sample.use"]);
      await expect(() => saveRole(app, { id: "sample-space-role", name: "测试空间角色", scope: "space", permissions: ["sample.use"] })).rejects.toThrow("不认识的权限");
      await expect(() => saveRole(app, { name: "未知权限角色", scope: "global", permissions: ["sample.unknown"] })).rejects.toThrow("不认识的权限");
      const ownerToken = await createApiToken(app, "owner", "test-owner");
      const memberPath = "/api/members/member-test/capabilities";
      const ownerHeaders = { authorization: `Bearer ${ownerToken}` };
      const draft = (await server.inject({ url: memberPath, headers: ownerHeaders })).json();
      expect(draft.overrides).toContainEqual({ capability: "sample.use", scope_kind: "global", scope_id: "", effect: "allow" });
      const savedOverrides = [...draft.overrides, { capability: "ask.send", scope_kind: "global", scope_id: "", effect: "deny" }];
      expect((await server.inject({ method: "PUT", url: memberPath, headers: ownerHeaders, payload: { preset: draft.preset, overrides: savedOverrides } })).statusCode).toBe(200);
      expect((await server.inject({ url: memberPath, headers: ownerHeaders })).json().overrides).toEqual(expect.arrayContaining(savedOverrides));
      expect(await can(app, "member-test", "ask.send")).toBe(false);
      expect((await server.inject({ method: "PUT", url: memberPath, headers: ownerHeaders, payload: { preset: draft.preset, overrides: [{ ...draft.overrides[0], scope_kind: "space", scope_id: "personal" }] } })).statusCode).toBe(400);
      expect((await server.inject({ method: "PUT", url: memberPath, headers: ownerHeaders, payload: { preset: draft.preset, overrides: [{ ...draft.overrides[0], capability: "sample.unknown" }] } })).statusCode).toBe(400);
      expect(await can(app, "member-test", "sample.use")).toBe(false);
      await server.close(); server = undefined;

      syncModules({});
      expect(await can(app, "member-test", "sample.use")).toBe(true);
      expect(await can(app, "owner", "sample.use")).toBe(true);
      expect(isCapability("sample.use")).toBe(true);
      expect(ROUTE_RULES["GET /api/sample/ping"]).toBe("public");
      expect(extensions("finishChecks")).toContain(check);
      server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
      expect((await server.inject("/api/sample/ping")).statusCode).toBe(200);
      expect((await finish()).text).toContain("测试检查通过");
    } finally {
      await server?.close();
      await app.events.emit("close");
      app.db.close();
      rmSync(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it("关闭设计模块后接口与规则表仍相等，权限和两个扩展点一起撤掉", async () => {
    const app = await testApp();
    syncModules({ modules: { disabled: ["uidesign"] } });
    registeredRoutes.clear();
    const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
    try {
      expect(Object.keys(ROUTE_RULES).filter((key) => key.includes("/api/uidesign/"))).toEqual([]);
      expect([...registeredRoutes].filter((key) => key.includes("/api/uidesign/"))).toEqual([]);
      const listed = new Set(Object.keys(ROUTE_RULES));
      expect([...registeredRoutes].filter((key) => {
        const [method, url] = key.split(" ");
        return !["HEAD", "OPTIONS"].includes(method) && !listed.has(key) && !listed.has(`* ${url}`);
      })).toEqual([]);
      const urls = new Set([...registeredRoutes].map((key) => key.split(" ")[1]));
      expect([...listed].filter((key) => key.startsWith("* ") ? !urls.has(key.slice(2)) : !registeredRoutes.has(key))).toEqual([]);
      expect((await capabilityCatalog(app)).filter((c) => c.key.startsWith("uidesign."))).toEqual([]);
      for (const cap of ["uidesign.spec.edit", "uidesign.proto", "uidesign.fix"] as const) {
        expect(isCapability(cap)).toBe(false);
        expect(await can(app, "owner", cap)).toBe(false);
      }
      expect((await saveRole(app, { id: "design-role", name: "设计角色", scope: "global", permissions: ["uidesign.spec.edit", "uidesign.fix"] })).permissions).toEqual(["uidesign.spec.edit", "uidesign.fix"]);
      expect((await saveRole(app, { id: "design-space-role", name: "设计空间角色", scope: "space", permissions: ["uidesign.fix"] })).permissions).toEqual(["uidesign.fix"]);
      await expect(() => saveRole(app, { name: "设计规范空间角色", scope: "space", permissions: ["uidesign.spec.edit"] })).rejects.toThrow("不认识的权限");
      expect(extensions("finishChecks")).toEqual([]);
      // “有人找你”也登记了一个放行（成员交自己那次处理的结果），关设计模块不影响它。
      expect(extensions("runToolGrants")).not.toContain(fixRunTool);
      expect((await server.inject("/api/uidesign/specs")).statusCode).toBe(404);
      expect((await server.inject("/api/modules")).json().some((m: { id: string }) => m.id === "uidesign")).toBe(false);
    } finally {
      await server.close();
      app.db.close();
      rmSync(app.home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it.each([false, true])("boot 等待启用模块的异步 start 并在关闭时停止（disabled=%s）", async (disabled) => {
    const stop = vi.fn();
    const started: string[] = [];
    setModulesForTests([...builtin, { id: "sample", label: "测试模块", async start() {
      await Promise.resolve();
      started.push("sample");
      return stop;
    } }]);
    const home = await testHome({ modules: { disabled: disabled ? ["sample"] : [] } });
    const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
    stopWorker();
    try {
      expect(started).toEqual(disabled ? [] : ["sample"]);
      await server.close();
      expect(stop).toHaveBeenCalledTimes(disabled ? 0 : 1);
    } finally {
      await server.close();
      stopWorker();
      app.db.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  });

  it.each<Partial<ModuleManifest>>([
    { capabilities: { "other.use": ["global", "测试", "测试"] as const } },
    { routes: { rules: { "GET /api/other/ping": "self" as const }, register() {} } },
    { routes: { rules: { "GET /api/sample": "self" as const }, register() {} } },
  ])("启动同步拒绝模块命名空间之外的登记：%j", (part) => {
    setModulesForTests([...builtin, { id: "sample", label: "测试模块", ...part }]);
    expect(() => syncModules({ modules: { disabled: ["sample"] } })).toThrow(/模块 sample/);
  });
});
