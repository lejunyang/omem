import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig, saveConfig } from "../../../src/core/config.ts";
import { one, run } from "../../../src/core/db.ts";
import { declaredRole, roleFile, roleGroupOf, roleGroups, upkeepRoles } from "../../../src/kernel/agent/role-catalog.ts";
import { setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../../src/kernel/modules/manifest.ts";
import { defaultSchedule, ensureDefaultSchedules, listSchedules, registerScheduleKind, scheduleLabels, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { testApp } from "../../helpers.ts";

const role = "old-editor";
const roleDeclaration = (name = role) => ({ name, file: pathToFileURL(resolve("test/fixtures/editor.md")), group: "wiki", upkeep: true });
const roleModule = (): ModuleManifest => ({ id: "sample", label: "校对", adopts: { roles: [role] }, roles: [roleDeclaration()] });

afterEach(() => {
  setModulesForTests();
  syncModules({});
});

const kind = "old-check";
const runModule = (handler = vi.fn(async () => ({ checked: true }))): ModuleManifest => ({
  id: "sample", label: "校对", adopts: { runKinds: [kind] }, runKinds: { [kind]: handler },
});
// worker 只启动一次、停止后不重置；每个运行验收在独立进程走真实队列。
function nativeWorker(body: string) {
  const url = (file: string) => JSON.stringify(pathToFileURL(resolve(file)).href);
  nativeScript(`
    import assert from "node:assert/strict";
    const { testApp, openHome, writeHomeConfig } = await import(${url("test/helpers.ts")});
    const { run } = await import(${url("src/core/db.ts")});
    const { now } = await import(${url("src/core/util.ts")});
    const { getRun, startWorker, stopWorker, waitForRun, createRun } = await import(${url("src/kernel/agent/run/runs.ts")});
    const { runKinds } = await import(${url("src/kernel/agent/run/run-kinds.ts")});
    const { handlers } = await import(${url("src/kernel/runs/handlers.ts")});
    const { setModulesForTests, syncModules } = await import(${url("src/kernel/modules/host.ts")});
    const kind = "old-check";
    const insertOldRun = (app, id, notBefore = null) => run(app.db,
      "insert into runs(id,kind,status,title,input,created_at,user_id,beneficiary_id,identity_id,not_before) values(?,?,?,?,?,?,?,?,?,?)",
      id, kind, "queued", "旧校对任务", "{}", now(), "owner", "owner", "owner", notBefore);
    let calls = 0;
    const handler = async () => { calls++; return { checked: true }; };
    const m = { id: "sample", label: "校对", adopts: { runKinds: [kind] }, runKinds: { [kind]: handler } };
    ${body}
  `);
}

it("先存入 runs 的旧名运行在接管后由模块处理，开关开恢复同一处理者", () => {
  nativeWorker(`
    const app = await testApp();
    await insertOldRun(app, "old-queued");
    setModulesForTests([m]);
    runKinds.push(kind);
    assert.throws(() => syncModules({}), /sample.*old-check/);
    runKinds.pop();
    syncModules({});
    assert.equal(handlers.get(kind), handler);
    try {
      await startWorker(app);
      const first = await waitForRun(app, "old-queued");
      assert.equal(first.status, "done");
      assert.deepEqual(first.output, { checked: true });
      syncModules({ modules: { disabled: [m.id] } });
      assert.equal(handlers.has(kind), false);
      syncModules({});
      syncModules({});
      assert.equal(handlers.get(kind), handler);
      const next = await createRun(app, { kind, title: "再次校对", userId: "owner" });
      assert.equal((await waitForRun(app, next.id)).status, "done");
      assert.equal(calls, 2);
    } finally { stopWorker(); app.db.close(); }
  `);
});

it("模块关闭后重开同一数据目录，原排队和延期运行取消且不回落核心处理者", () => {
  nativeWorker(`
    let app = await testApp();
    const home = app.home;
    setModulesForTests([m]);
    syncModules({});
    await insertOldRun(app, "restart-queued");
    await insertOldRun(app, "restart-deferred", new Date(Date.now() + 3600000).toISOString());
    app.db.close();
    writeHomeConfig(home, { modules: { disabled: [m.id] } });
    app = await openHome(home);
    let coreCalls = 0;
    handlers.set(kind, async () => { coreCalls++; return { core: true }; });
    try {
      await startWorker(app);
      for (const id of ["restart-queued", "restart-deferred"]) {
        const row = await waitForRun(app, id);
        assert.equal(row.status, "cancelled");
        assert.equal(row.error, "模块 sample 已关闭");
      }
      assert.equal(calls, 0);
      assert.equal(coreCalls, 0);
      syncModules({});
      assert.equal(handlers.get(kind), handler);
      assert.equal((await getRun(app, "restart-queued")).status, "cancelled");
      assert.equal((await getRun(app, "restart-deferred")).status, "cancelled");
    } finally { stopWorker(); app.db.close(); }
  `);
});

it.each([false, true])("运行接管在模块关闭 %s 时也校验核心冲突、重复归属和缺少声明", disabled => {
  const config = disabled ? { modules: { disabled: ["sample", "second"] } } : {};
  setModulesForTests([{ ...runModule(), adopts: { runKinds: ["ask"] }, runKinds: { ask: vi.fn() } }]);
  expect(() => syncModules(config)).toThrow(/sample.*ask/);
  const m = runModule();
  setModulesForTests([m, { ...m, id: "second" }]);
  expect(() => syncModules(config)).toThrow(/second.*sample.*old-check/);
  setModulesForTests([{ ...m, runKinds: {} }]);
  expect(() => syncModules(config)).toThrow(/sample.*old-check/);
  setModulesForTests([{ ...m, adopts: undefined }]);
  expect(() => syncModules(config)).toThrow(/sample.*old-check/);
});

it("接管的角色沿用原名、组末位置和 upkeep，关闭仍能保存设置，再开恢复", async () => {
  const app = await testApp();
  const file = join(app.home, role + ".md");
  writeFileSync(file, "---\ndescription: 校对\ntools: [search]\n---\n核实出处。\n");
  const m = roleModule();
  m.roles![0].file = pathToFileURL(file);
  setModulesForTests([m]);
  try {
    syncModules({});
    expect(roleFile(role)).toEqual(pathToFileURL(file));
    const { snapshotRoleFiles, delegatableRole, parseRoleText } = await import("../../../src/kernel/agent/prompt/builtin-roles.ts");
    const { loadRole } = await import("../../../src/kernel/agent/load-role.ts");
    snapshotRoleFiles();
    const updated = "---\ndescription: 新版\ntools: [group:future]\n---\n新说明。\n";
    writeFileSync(file, updated);
    expect(() => parseRoleText(updated)).toThrow(/^角色配置有误，没有这些工具分组：group:future$/);
    expect(delegatableRole(role)).toBe(false);
    expect(loadRole(role, app).description).toBe("校对");
    expect(roleGroupOf(role)?.id).toBe("wiki");
    expect(roleGroupOf(role)?.roles.at(-1)).toBe(role);
    expect(upkeepRoles.has(role)).toBe(true);
    const groups = structuredClone(roleGroups);
    const upkeep = [...upkeepRoles];
    syncModules({ modules: { disabled: [m.id] } });
    expect(() => roleFile(role)).toThrow(expect.objectContaining({ status: 404, message: expect.stringContaining("sample") }));
    expect(roleGroupOf(role)).toBeUndefined();
    expect(upkeepRoles.has(role)).toBe(false);
    expect(declaredRole(role)).toBe(true);
    app.config.agents.roles[role] = "test-backend";
    await saveConfig(app.config, app.home);
    expect(loadConfig(app.home).agents.roles[role]).toBe("test-backend");
    syncModules({});
    syncModules({});
    expect(roleFile(role)).toEqual(pathToFileURL(file));
    expect(roleGroups).toEqual(groups);
    expect([...upkeepRoles]).toEqual(upkeep);
  } finally { app.db.close(); }
});

it.each([false, true])("角色接管在模块关闭 %s 时也校验核心冲突、重复归属和缺少声明", disabled => {
  const config = disabled ? { modules: { disabled: ["sample", "second"] } } : {};
  const core = { ...roleModule(), adopts: { roles: ["distiller"] }, roles: [roleDeclaration("distiller")] };
  setModulesForTests([core]);
  expect(() => syncModules(config)).toThrow(/sample.*distiller/);
  const m = roleModule();
  setModulesForTests([m, { ...m, id: "second" }]);
  expect(() => syncModules(config)).toThrow(/second.*sample.*old-editor/);
  setModulesForTests([{ ...m, roles: [] }]);
  expect(() => syncModules(config)).toThrow(/sample.*old-editor/);
  setModulesForTests([{ ...m, adopts: undefined }]);
  expect(() => syncModules(config)).toThrow(/sample.*old-editor/);
});

// 私有核心清单只在原生子进程的内存副本里暴露，生产文件和清单保持原样。
function nativeCatalog(file: string, exports: string, body: string) {
  const url = pathToFileURL(resolve(file));
  const require = createRequire(url);
  const source = readFileSync(url, "utf8")
    .replace(/from "([^\"]+)"/g, (_, name: string) => `from ${JSON.stringify(name.startsWith(".") ? new URL(name, url).href : name.startsWith("node:") ? name : pathToFileURL(require.resolve(name)).href)}`)
    .replaceAll("import.meta.url", JSON.stringify(url.href)) + `\nexport { ${exports} };\n`;
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
  const script = `
    import assert from "node:assert/strict";
    const catalog = await import(${JSON.stringify("data:text/javascript;base64," + Buffer.from(code).toString("base64"))});
    const { setModulesForTests, syncModules } = await import(${JSON.stringify(pathToFileURL(resolve("src/kernel/modules/host.ts")).href)});
    ${body}
  `;
  nativeScript(script);
}

function nativeScript(script: string) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  expect(result.status, result.error?.message ?? result.stderr + result.stdout).toBe(0);
}

it("旧角色临时加入核心清单时拒绝接管，移除后由模块登记", () => {
  nativeCatalog("src/kernel/agent/role-catalog.ts", "coreNames", `
    const name = "old-editor";
    const file = new URL("file:///editor.md");
    setModulesForTests([{ id: "sample", label: "校对", adopts: { roles: [name] }, roles: [{ name, file, group: "wiki", upkeep: true }] }]);
    catalog.coreNames.push(name);
    assert.throws(() => syncModules({}), /sample.*old-editor/);
    catalog.coreNames.pop();
    syncModules({});
    assert.equal(catalog.roleFile(name), file);
    assert.equal(catalog.roleGroupOf(name).roles.at(-1), name);
    assert.equal(catalog.upkeepRoles.has(name), true);
  `);
});

const tick = "old-daily";
const tickKind = "old-tick";
const scheduleModule = (scheduled = vi.fn()): ModuleManifest => ({
  id: "sample", label: "校对", adopts: { schedules: [tick] },
  schedules: [{ id: tick, kind: tickKind, cron: "17 3 * * *", enabled: true, label: "每天校对", run: scheduled }],
});

it("接管定时保留停用、自定义 cron 和配置，关闭不注册，再开恢复且只注册一次", async () => {
  const app = await testApp();
  const scheduled = vi.fn();
  const fallback = vi.fn();
  const m = scheduleModule(scheduled);
  await run(app.db, "insert into schedules(id,kind,cron,config,enabled,last_run_at) values(?,?,?,?,?,?)",
    tick, tickKind, "42 6 * * *", '{"batch":7}', 0, "2026-12-01T06:42:00.000Z");
  const record = () => one(app.db, "select id,kind,cron,config,enabled,last_run_at from schedules where id = ?", tick);
  const before = await record();
  setModulesForTests([m]);
  registerScheduleKind(tickKind, fallback);
  try {
    syncModules({});
    await ensureDefaultSchedules(app);
    expect(await record()).toEqual(before);
    expect(defaultSchedule(tick)).toMatchObject({ id: tick, kind: tickKind, enabled: true });
    expect(scheduleLabels[tickKind]).toBe("每天校对");
    expect((await listSchedules(app)).find(s => s.id === tick)).toMatchObject({ enabled: false, cron: "42 6 * * *", config: { batch: 7 } });
    expect(await triggerSchedule(app, tick)).toBe(true);
    expect(scheduled).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    const first = await record();
    const schedules = await listSchedules(app);
    syncModules({ modules: { disabled: [m.id] } });
    await ensureDefaultSchedules(app);
    expect(defaultSchedule(tick)).toBeUndefined();
    expect(scheduleLabels[tickKind]).toBeUndefined();
    expect((await listSchedules(app)).some(s => s.id === tick)).toBe(false);
    expect(await triggerSchedule(app, tick)).toBe(false);
    expect(await record()).toEqual(first);
    syncModules({});
    syncModules({});
    await ensureDefaultSchedules(app);
    expect(await listSchedules(app)).toEqual(schedules);
    expect(await record()).toEqual(first);
    expect(await triggerSchedule(app, tick)).toBe(true);
    expect(scheduled).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();

    // A previous version left the schedule behind but its module is no longer installed.
    const last = await record();
    setModulesForTests([]);
    syncModules({});
    expect(await triggerSchedule(app, tick)).toBe(false);
    expect(await record()).toEqual(last);
    expect(scheduled).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();
  } finally { app.db.close(); }
});

it.each([false, true])("定时接管在模块关闭 %s 时也校验核心冲突、重复归属和缺少声明", disabled => {
  const config = disabled ? { modules: { disabled: ["sample", "second"] } } : {};
  const m = scheduleModule();
  setModulesForTests([{ ...m, adopts: { schedules: ["heartbeat"] }, schedules: [{ ...m.schedules![0], id: "heartbeat", kind: "heartbeat" }] }]);
  expect(() => syncModules(config)).toThrow(/sample.*heartbeat/);
  setModulesForTests([m, { ...m, id: "second" }]);
  expect(() => syncModules(config)).toThrow(/second.*sample.*old-daily/);
  setModulesForTests([{ ...m, schedules: [] }]);
  expect(() => syncModules(config)).toThrow(/sample.*old-daily/);
  setModulesForTests([m, { id: "second", label: "重复种类", schedules: [{ ...m.schedules![0], id: "second-daily" }] }]);
  expect(() => syncModules(config)).toThrow(/second.*sample.*old-tick/);
});

it("旧定时临时加入核心清单时拒绝接管，移除后沿用原 ID 登记", () => {
  nativeCatalog("src/kernel/runs/scheduler.ts", "DEFAULTS", `
    const s = { id: "old-daily", kind: "old-tick", cron: "17 3 * * *", enabled: true, label: "每天校对", run() {} };
    setModulesForTests([{ id: "sample", label: "校对", adopts: { schedules: [s.id] }, schedules: [s] }]);
    const original = catalog.DEFAULTS[0];
    catalog.DEFAULTS[0] = s;
    assert.throws(() => syncModules({}), /sample.*old-daily/);
    catalog.DEFAULTS[0] = original;
    syncModules({});
    assert.equal(catalog.defaultSchedule(s.id).kind, s.kind);
    syncModules({ modules: { disabled: ["sample"] } });
    assert.equal(catalog.defaultSchedule(s.id), undefined);
    syncModules({});
    assert.equal(catalog.DEFAULTS.filter(d => d.id === s.id).length, 1);
  `);
});

it("同一模块开关开后角色分组、运行处理者和定时均与首次开启一致", () => {
  const url = (file: string) => JSON.stringify(pathToFileURL(resolve(file)).href);
  nativeWorker(`
    const { roleFile, roleGroups, upkeepRoles } = await import(${url("src/kernel/agent/role-catalog.ts")});
    const { defaultSchedule, ensureDefaultSchedules, listSchedules, triggerSchedule } = await import(${url("src/kernel/runs/scheduler.ts")});
    const app = await testApp();
    const file = new URL("file:///editor.md");
    let ticks = 0;
    m.adopts.roles = ["old-editor"];
    m.roles = [{ name: "old-editor", file, group: "wiki", upkeep: true }];
    m.adopts.schedules = ["old-daily"];
    m.schedules = [{ id: "old-daily", kind: "old-tick", cron: "17 3 * * *", enabled: true, label: "每天校对", run() { ticks++; } }];
    setModulesForTests([m]);
    syncModules({});
    await ensureDefaultSchedules(app);
    const groups = structuredClone(roleGroups);
    const upkeep = [...upkeepRoles];
    const defaults = defaultSchedule("old-daily");
    const schedules = await listSchedules(app);
    try {
      await startWorker(app);
      syncModules({ modules: { disabled: [m.id] } });
      assert.throws(() => roleFile("old-editor"), e => e.status === 404);
      assert.equal(handlers.has(kind), false);
      assert.equal(await triggerSchedule(app, "old-daily"), false);
      syncModules({});
      syncModules({});
      await ensureDefaultSchedules(app);
      assert.equal(roleFile("old-editor"), file);
      assert.deepEqual(roleGroups, groups);
      assert.deepEqual([...upkeepRoles], upkeep);
      assert.equal(handlers.get(kind), handler);
      assert.deepEqual(defaultSchedule("old-daily"), defaults);
      assert.deepEqual(await listSchedules(app), schedules);
      const next = await createRun(app, { kind, title: "再次校对", userId: "owner" });
      assert.equal((await waitForRun(app, next.id)).status, "done");
      assert.equal(await triggerSchedule(app, "old-daily"), true);
      assert.equal(calls, 1);
      assert.equal(ticks, 1);
    } finally { stopWorker(); app.db.close(); }
  `);
});
