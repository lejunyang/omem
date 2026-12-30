import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it } from "vitest";
import { changeContext, type ContextSettings } from "../../../src/app/context-settings.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { configPath, editConfigDocument, loadConfig, prepareConfigSave, readConfigDocument, saveConfig } from "../../../src/core/config.ts";
import { one } from "../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../src/core/users.ts";
import { contextActive } from "../../../src/kernel/modules/context-state.ts";
import { clearContextRegistryForTests } from "../../../src/kernel/modules/context-registry.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp, testHome } from "../../helpers.ts";

const homes = new Set<string>();
const home = async (config: Record<string, unknown>) => {
  const dir = await testHome(config);
  homes.add(dir);
  return dir;
};
let app: Awaited<ReturnType<typeof testApp>> | undefined;
let server: FastifyInstance | undefined;
const close = async () => {
  await server?.close();
  server = undefined;
  app?.db.close();
  app = undefined;
};
afterEach(async () => {
  try { await close(); }
  finally {
    syncModules({});
    for (const dir of homes) rmSync(dir, { recursive: true, force: true });
    homes.clear();
  }
});
const kind = (view: ContextSettings, id: string) => view.kinds.find(k => k.id === id);

it("单项开关保留兄弟种类和未知旧项，旧定时计划按普通未知键处理，并发整份保存拒绝覆盖", async () => {
  const legacy = { id: "sample-intent", schedules: ["heartbeat"] };
  const dir = await home({ context: { disabled: ["old-kind"], futureField: "保留" }, timezone: "UTC",
    _presetScheduleIntent: legacy, token: "synthetic-secret" });
  const config = loadConfig(dir);
  expect(config).toHaveProperty("_presetScheduleIntent", legacy);
  const stale = prepareConfigSave({ ...config, timezone: "Asia/Shanghai" }, dir);
  expect(stale.candidate).toHaveProperty("_presetScheduleIntent", legacy);

  const result = await changeContext(dir, "people", false);
  expect(result.unknown).toEqual(["old-kind"]);
  expect(readConfigDocument(dir).context).toEqual({ disabled: ["old-kind", "people"], futureField: "保留" });
  await expect(() => stale.write()).rejects.toThrow("设置已在别处修改");
  const second = await changeContext(dir, "definitions", false);
  expect(kind(second, "people")?.nextEnabled).toBe(false);
  expect(readConfigDocument(dir).context).toEqual({ disabled: ["old-kind", "people", "definitions"], futureField: "保留" });

  await saveConfig({ ...loadConfig(dir), timezone: "Asia/Shanghai" }, dir);
  expect(readConfigDocument(dir)).toMatchObject({ timezone: "Asia/Shanghai", _presetScheduleIntent: legacy, token: "synthetic-secret" });
  expect(readConfigDocument(dir).context).toEqual({ disabled: ["old-kind", "people", "definitions"], futureField: "保留" });
});

it("拒绝坏文件；验证失败不会留下临时设置", async () => {
  const dir = await home({ context: { disabled: ["old-kind"] } });
  const path = configPath(dir), original = readFileSync(path, "utf8");
  await expect(() => editConfigDocument(dir, () => { throw new Error("预览不匹配"); })).rejects.toThrow("预览不匹配");
  expect(readFileSync(path, "utf8")).toBe(original);
  writeFileSync(path, "{not-json");
  await expect(() => changeContext(dir, "people", false)).rejects.toThrow("设置文件格式有误");
  expect(readFileSync(path, "utf8")).toBe("{not-json");
});

it("HTTP 依照系统设置权限，返回当前及重启后的种类；未知、核心和多填字段拒绝", async () => {
  const dir = await home({ context: { disabled: ["old-kind"] }, members: { ownerSeesPersonal: false }, token: "test-api-owner-token" });
  const start = async () => {
    app = await testApp(dir);
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  };
  const headers = { authorization: "Bearer test-api-owner-token" };
  await start();
  const actor = async (id: string, role = "observer") => {
    await createUser(app!, { id, name: id, role });
    return { authorization: `Bearer ${await createApiToken(app!, id, "test")}` };
  };
  const member = await actor("observer-member");
  const regular = await actor("regular-member", "member");
  const viewOnly = await actor("observer-view");
  const put = (data: Record<string, unknown>, as = headers) => server!.inject({ method: "PUT", url: "/api/context", headers: as, payload: data });
  const get = (as = headers) => server!.inject({ method: "GET", url: "/api/context", headers: as });
  const active = (as = headers) => server!.inject({ method: "GET", url: "/api/modules/context", headers: as });
  for (const method of ["GET", "HEAD"] as const)
    expect((await server!.inject({ method, url: "/api/modules/context" })).statusCode).toBe(401);
  const memberActive = await active(member), ownerActive = await active();
  expect(memberActive.statusCode, memberActive.body).toBe(200);
  expect(memberActive.json()).toEqual(ownerActive.json());
  const regularActive = await active(regular);
  expect(regularActive.statusCode, regularActive.body).toBe(200);
  expect(regularActive.json()).toEqual(ownerActive.json());
  expect(memberActive.headers["cache-control"]).toBe("no-store");
  expect(Object.keys(memberActive.json())).toEqual(["activeContextIds"]);
  expect(memberActive.json().activeContextIds).toEqual(expect.arrayContaining(["items", "lines", "requirements"]));
  expect(memberActive.json().activeContextIds).not.toContain("old-kind");
  expect((await server!.inject({ method: "HEAD", url: "/api/modules/context", headers: member })).statusCode).toBe(200);
  const legacyModules = (await server!.inject({ url: "/api/modules", headers: member })).json();
  expect(Array.isArray(legacyModules)).toBe(true);
  expect(Object.hasOwn(legacyModules, "activeContextIds")).toBe(false);
  // The empty projection is still an available endpoint; it is not an absent field or legacy response.
  const restoreRegistry = clearContextRegistryForTests();
  try { expect((await active(member)).json()).toEqual({ activeContextIds: [] }); }
  finally { restoreRegistry(); }
  expect((await server!.inject("/api/context")).statusCode).toBe(401);
  expect((await get(member)).statusCode).toBe(403);
  expect((await put({ id: "items", enabled: false }, member)).statusCode).toBe(403);
  const grant = await server!.inject({ method: "PUT", url: "/api/members/observer-view/capabilities", headers,
    payload: { preset: "observer", overrides: [{ capability: "settings.system.view", scope_kind: "global", effect: "allow" }] } });
  expect(grant.statusCode, grant.body).toBe(200);
  const baseline = await get(viewOnly);
  expect(baseline.statusCode, baseline.body).toBe(200);
  expect(baseline.body).not.toContain("test-api-owner-token");
  expect((await server!.inject({ method: "HEAD", url: "/api/context", headers: viewOnly })).statusCode).toBe(200);
  expect((await put({ id: "items", enabled: false }, viewOnly)).statusCode).toBe(403);

  for (const payload of [{ id: "no-such-kind", enabled: false }, { id: "sources", enabled: false }, { id: "items", enabled: false, force: true }])
    expect((await put(payload)).statusCode).toBe(400);
  const response = await put({ id: "items", enabled: false });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ changed: true, restartRequired: true, unknown: ["old-kind"] });
  expect(kind(response.json(), "items")).toMatchObject({ configuredEnabled: false, effectiveEnabled: true, nextEnabled: false, nextReason: "config" });
  expect(kind(response.json(), "definitions")?.object).toMatchObject({ ref: "src", tool: "read_source", history: false });
  expect(kind(response.json(), "flows")?.object?.fields.map(f => f.id)).toContain("assignee");
  expect(kind(response.json(), "lines")).toMatchObject({ configuredEnabled: true, effectiveEnabled: true, nextEnabled: false, nextReason: "requires items" });
  expect(kind(response.json(), "requirements")).toMatchObject({ configuredEnabled: true, effectiveEnabled: true, nextEnabled: true });
  expect(contextActive("items")).toBe(true);
  expect((await active(member)).json()).toEqual(memberActive.json());
  const audit = async () => (await one<{ count: number }>(app!.db, "select count(*) count from audit_events where action=? and target=?", "context.update", "items"))?.count;
  expect(await audit()).toBe(1);
  expect((await put({ id: "items", enabled: false })).json().changed).toBe(false);
  expect(await audit()).toBe(1);
  await close(); await start();
  const actual = (await get()).json();
  expect(actual.restartRequired).toBe(false);
  expect(kind(actual, "lines")).toMatchObject({ effectiveEnabled: false, effectiveReason: "requires items", nextEnabled: false });
  expect(contextActive("items")).toBe(false);
  const after = (await active(member)).json();
  expect(after).toEqual((await active()).json());
  expect(after.activeContextIds).toContain("requirements");
  expect(after.activeContextIds).not.toContain("items");
  expect(after.activeContextIds).not.toContain("lines");
  expect((await get(member)).statusCode).toBe(403);
  expect((await get(regular)).statusCode).toBe(403);
  expect((await active(regular)).json()).toEqual(after);
  expect((await put({ id: "items", enabled: true }, member)).statusCode).toBe(403);
  expect((await server!.inject({ url: "/api/settings?section=system", headers: member })).statusCode).toBe(403);
  const restored = await put({ id: "items", enabled: true });
  expect(restored.json()).toMatchObject({ changed: true, restartRequired: true });
  expect(kind(restored.json(), "lines")).toMatchObject({ effectiveEnabled: false, nextEnabled: true });
  expect(readConfigDocument(dir).context).toEqual({ disabled: ["old-kind"] });
}, 30_000);

it("正式 CLI 可单独读写种类，启种类不启用关闭的提供模块或依赖", async () => {
  const dir = await home({ modules: { disabled: ["items"] }, context: { disabled: ["items", "old-kind"] } });
  const args = [join(process.cwd(), "src/cli-main.ts"), "--home", dir, "context"];
  const cli = (...action: string[]) => execFileSync(process.execPath, [...args, ...action], { encoding: "utf8" });
  expect(cli("enable", "items")).toMatch(/所属模块 items 关着/);
  expect(readConfigDocument(dir)).toMatchObject({ modules: { disabled: ["items"] }, context: { disabled: ["old-kind"] } });
  expect(cli("disable", "people")).toMatch(/下次启动：关闭/);
  expect(cli()).toContain("保留未识别的旧设置：old-kind");
  expect(spawnSync(process.execPath, [...args, "disable", "search"], { encoding: "utf8" })).toMatchObject({ status: 1, stderr: expect.stringContaining("核心种类 search 不可切换") });
}, 60_000);

it("HTTP 同一个入口开关模块：依赖它的模块和它提供的种类一起在重启后关；未知模块、同时写两种 id 拒绝", async () => {
  const dir = await home({ token: "test-api-owner-token" });
  const start = async () => {
    app = await testApp(dir);
    server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  };
  const headers = { authorization: "Bearer test-api-owner-token" };
  await start();
  await createUser(app!, { id: "plain-member", name: "plain-member", role: "member" });
  const member = { authorization: `Bearer ${await createApiToken(app!, "plain-member", "test")}` };
  const put = (data: Record<string, unknown>, as = headers) => server!.inject({ method: "PUT", url: "/api/context", headers: as, payload: data });
  const row = (view: ContextSettings, id: string) => view.modules.find(m => m.id === id);

  const before = (await server!.inject({ url: "/api/context", headers })).json() as ContextSettings;
  expect(row(before, "wiki")).toMatchObject({ configuredEnabled: true, effectiveEnabled: true, nextEnabled: true });
  expect(row(before, "work")?.requires).toContain("wiki");
  expect(before.restartRequired).toBe(false);

  expect((await put({ module: "wiki", enabled: false }, member)).statusCode).toBe(403);
  for (const payload of [{ module: "no-such-module", enabled: false }, { module: "wiki", id: "pages", enabled: false }])
    expect((await put(payload)).statusCode).toBe(400);
  const saved = await put({ module: "wiki", enabled: false });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json()).toMatchObject({ changed: true, restartRequired: true });
  expect(row(saved.json(), "wiki")).toMatchObject({ configuredEnabled: false, effectiveEnabled: true, nextEnabled: false });
  expect(row(saved.json(), "work")).toMatchObject({ configuredEnabled: true, effectiveEnabled: true, nextEnabled: false, blockedBy: "wiki" });
  expect(kind(saved.json(), "pages")).toMatchObject({ effectiveEnabled: true, nextEnabled: false, nextReason: "module" });
  expect(readConfigDocument(dir).modules).toEqual({ disabled: ["wiki"] });
  const audit = async () => (await one<{ count: number }>(app!.db, "select count(*) count from audit_events where action=? and target=?", "modules.update", "wiki"))?.count;
  expect(await audit()).toBe(1);
  expect((await put({ module: "wiki", enabled: false })).json().changed).toBe(false);
  expect(await audit()).toBe(1);

  await close(); await start();
  const actual = (await server!.inject({ url: "/api/context", headers })).json() as ContextSettings;
  expect(actual.restartRequired).toBe(false);
  expect(row(actual, "wiki")).toMatchObject({ effectiveEnabled: false, nextEnabled: false });
  expect(row(actual, "work")).toMatchObject({ effectiveEnabled: false, blockedBy: "wiki" });
  const restored = await put({ module: "wiki", enabled: true });
  expect(restored.json()).toMatchObject({ changed: true, restartRequired: true });
  expect(row(restored.json(), "work")).toMatchObject({ effectiveEnabled: false, nextEnabled: true });
  expect(readConfigDocument(dir).modules).toEqual({ disabled: [] });
}, 30_000);
