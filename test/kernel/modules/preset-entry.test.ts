import { Command } from "commander";
import Fastify from "fastify";
import fs, { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, expect, it, vi } from "vitest";
import { applyCliPreset, presetsCommands } from "../../../src/app/cli-presets.ts";
import { registerPresetRoutes } from "../../../src/app/http/presets.ts";
import { applyPreset, listPresets, previewPresetApplication } from "../../../src/app/preset-apply.ts";
import { configPath, editConfigDocument, readConfigDocument } from "../../../src/core/config.ts";
import { all, dbBackend, one, run } from "../../../src/core/db.ts";
import * as sync from "../../../src/kernel/db/sync.ts";
import { createUser } from "../../../src/core/users.ts";
import { HttpError } from "../../../src/core/util.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { ensureDefaultSchedules, registerScheduleKind, restartScheduler } from "../../../src/kernel/runs/scheduler.ts";
import { testApp, testHome, until, rested } from "../../helpers.ts";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); syncModules({}); });

it("管理员只能按仍匹配的预览应用，立即改定时，运行中的配置不变，内部补丁和凭据保密", async () => {
  const home = await testHome({
    embeddings: { provider: "api", apiKeyEnv: "FIXTURE_PRIVATE_REF" },
    modules: { disabled: ["lark", "future-module-id"] },
    lark: { enabled: "fixture-invalid-disabled-channel", appSecret: "fixture-private" },
  });
  const app = await testApp(home);
  const server = Fastify();
  try {
    await createUser(app, { id: "project-admin", name: "示例管理员", role: "member" });
    await ensureDefaultSchedules(app);
    const original = () => readFileSync(configPath(home), "utf8");
    const before = original();
    // Authentication is normally registered in app/http/server.ts. The handlers also check the viewer themselves.
    server.addHook("onRequest", async req => Object.assign(req, { userId: req.headers.authorization }));
    server.setErrorHandler((e, _, reply) => reply.code(e instanceof HttpError ? e.status : 500).send({ error: e instanceof Error ? e.message : "error" }));
    registerPresetRoutes(server, app);
    const id = "personal-notes";
    const send = (userId: string, path: string, payload?: unknown) => server.inject({
      method: path === "" ? "GET" : "POST",
      url: path ? `/api/presets/${id}/${path}` : "/api/presets",
      headers: { authorization: userId }, ...(payload !== undefined && { payload: payload as object }),
    });
    for (const path of ["", "preview", "apply"]) expect((await send("project-admin", path, path === "apply" ? { revision: "b".repeat(64) } : undefined)).statusCode).toBe(403);
    expect((await send("owner", "")).json().presets).toHaveLength(3);
    const preview = await send("owner", "preview");
    expect(preview.statusCode).toBe(200);
    expect(preview.body).not.toMatch(/fixture-private|FIXTURE_PRIVATE_REF|future-module|configPatch|expectedEnabled|_presetScheduleIntent/);
    expect(original()).toBe(before);
    expect((await send("owner", "apply", { revision: preview.json().revision, config: { lark: { enabled: true } } })).statusCode).toBe(400);

    await run(app.db, "update schedules set enabled=0 where id='heartbeat'");
    expect((await send("owner", "apply", { revision: preview.json().revision })).statusCode).toBe(409);
    expect(original()).toBe(before);
    const next = (await send("owner", "preview")).json();
    const response = await send("owner", "apply", { revision: next.revision });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ presetId: id, status: "saved", requiresRestart: true, skipped: [],
      scheduleChanges: next.changes.filter((c: { phase: string }) => c.phase === "schedules").length });
    expect(response.json()).not.toHaveProperty("pendingSchedules");
    expect(app.config.embeddings.provider).toBe("api");
    expect(await one(app.db, "select enabled from schedules where id='item-sweep'")).toEqual({ enabled: 0 });
    expect(readConfigDocument(home)).toMatchObject({
      embeddings: { provider: "none", apiKeyEnv: "FIXTURE_PRIVATE_REF" }, lark: { appSecret: "fixture-private" },
      modules: { disabled: expect.arrayContaining(["lark", "future-module-id"]) },
    });
    const catalog = await send("owner", "");
    expect(catalog.json()).toEqual({ presets: expect.any(Array), presetId: id });
    expect(original()).not.toContain("_presetScheduleIntent");
  } finally { await server.close(); app.db.close(); }
});

it("CLI 要求预览版本，保存即改定时，再应用同一预设无改动", async () => {
  const home = await testHome();
  const app = await testApp(home);
  await ensureDefaultSchedules(app);
  app.db.close();
  const printed = vi.spyOn(console, "log").mockImplementation(() => {});
  const parse = (args: string[]) => {
    const cli = new Command().exitOverride().configureOutput({ writeErr() {} });
    presetsCommands(cli, () => testApp(home));
    return cli.parseAsync(["presets", ...args], { from: "user" });
  };
  await expect(parse(["apply", "on-call"])).rejects.toMatchObject({ code: "commander.missingMandatoryOptionValue" });
  await parse(["preview", "on-call"]);
  const first = String(printed.mock.lastCall?.[0]);
  const revision = first.match(/revision: ([a-f0-9]{64})/)?.[1];
  expect(revision).toBeTruthy();
  const invoke = () => parse(["apply", "on-call", "--revision", revision!]);
  await invoke();
  expect(String(printed.mock.lastCall?.[0])).toContain("定时开关已生效");
  expect(String(printed.mock.lastCall?.[0])).toContain("下次启动");

  const opened = await testApp(home);
  try {
    expect((await listPresets(opened, "owner")).presetId).toBe("on-call");
    expect(await one(opened.db, "select enabled from schedules where id='activity'")).toEqual({ enabled: 0 });
    const current = await previewPresetApplication(opened, "owner", "on-call");
    expect(current.status).toBe("unchanged");
    const before = readFileSync(configPath(home), "utf8");
    expect(await applyPreset(opened, "owner", "on-call", current.revision)).toMatchObject({ status: "unchanged", requiresRestart: false });
    expect(readFileSync(configPath(home), "utf8")).toBe(before);
  } finally { opened.db.close(); }
});

it("只把旧授权的通用提醒纳入预览，不迁移、不回显授权配置；生效模块 schema 失败安全退出", async () => {
  const home = await testHome({
    lark: { appId: "fixture-app", enabled: "fixture-invalid", mentions: { reply: { p2p: "auto" } } },
  });
  // Booting this fixture is unnecessary: testApp loads the core config without starting the independently parsed modules.
  const app = await testApp(home);
  try {
    const old = await previewPresetApplication(app, "owner", "on-call");
    expect(old.warnings).toEqual(["existing-reply-authorization"]);
    expect(JSON.stringify(old)).not.toContain("fixture-app");
    expect(readConfigDocument(home)).toMatchObject({ lark: { mentions: { reply: { p2p: "auto" } } } });
    const before = readFileSync(configPath(home), "utf8");
    await expect(() => applyPreset(app, "owner", "on-call", old.revision)).rejects.toThrow("模块 lark");
    expect(readFileSync(configPath(home), "utf8")).toBe(before);
    await editConfigDocument(home, raw => { delete raw.lark; return { changed: true, result: null }; });
    expect((await previewPresetApplication(app, "owner", "on-call")).revision).not.toBe(old.revision);
    await expect(() => applyPreset(app, "owner", "on-call", old.revision)).rejects.toThrow("重新预览");
    // No connection is attempted. A later process must reopen the selected library before comparing its cron rows.
    await editConfigDocument(home, raw => {
      raw.database = { backend: app.config.database.backend === "postgres" ? "sqlite" : "postgres" };
      return { changed: true, result: null };
    });
    await expect(() => previewPresetApplication(app, "owner", "on-call")).rejects.toThrow("重新打开该库");
  } finally { app.db.close(); }
});

it("跳过同名的空间定时和类型已变的定时，其余照常保存，只回显标准任务 ID 和原因", async () => {
  const home = await testHome();
  const app = await testApp(home);
  try {
    await run(app.db, "insert into schedules(id,kind,cron,space_id,config,enabled) values(?,?,?,?,?,?)",
      "heartbeat", "heartbeat", "3 7 * * *", "demo-private-space", '{"note":"fixture-private-value"}', 1);
    await run(app.db, "insert into schedules(id,kind,cron,enabled) values('activity','rule','3 7 * * *',1)");
    const rows = () => all(app.db, "select * from schedules where id in ('heartbeat','activity') order by id");
    const prior = await rows();
    const plan = await previewPresetApplication(app, "owner", "personal-notes");
    expect(plan.status).toBe("ready");
    expect(plan.conflicts).toContainEqual({ phase: "schedules", path: "heartbeat", code: "schedule-space", blocking: false });
    expect(plan.changes.some(change => change.phase === "schedules" && change.path === "heartbeat")).toBe(false);
    expect(JSON.stringify(plan)).not.toMatch(/demo-private-space|fixture-private-value|3 7 \*/);
    const result = await applyPreset(app, "owner", "personal-notes", plan.revision);
    expect(result.skipped).toEqual([{ id: "heartbeat", reason: "space-scoped" }, { id: "activity", reason: "definition-changed" }]);
    expect(result.scheduleChanges).toBe(plan.changes.filter(c => c.phase === "schedules").length);
    expect(await rows()).toEqual(prior);
    expect(readConfigDocument(home).presetId).toBe("personal-notes");
  } finally { app.db.close(); }
});

it("切换预设保留上次应用后手动改过的开关，未改过的定时立即开关", async () => {
  const app = await testApp(await testHome());
  try {
    const apply = async (id: string) => applyPreset(app, "owner", id, (await previewPresetApplication(app, "owner", id)).revision);
    await apply("on-call");
    await run(app.db, "update schedules set enabled=1 where id='activity'");
    const prior = await one(app.db, "select * from schedules where id='activity'");
    const result = await apply("team-development");
    expect(result.skipped).toEqual([{ id: "activity", reason: "manual-change" }]);
    expect(await one(app.db, "select * from schedules where id='activity'")).toEqual(prior);
    expect(await one(app.db, "select enabled from schedules where id='repo-sync'")).toEqual({ enabled: 1 });
    await apply("personal-notes");
    expect(await one(app.db, "select enabled from schedules where id='repo-sync'")).toEqual({ enabled: 0 });
  } finally { app.db.close(); }
});

it("写配置失败时回滚已更新和新插入的定时，包括重新启用时间", async () => {
  const app = await testApp(await testHome());
  try {
    await run(app.db, "insert into schedules(id,kind,cron,enabled,last_run_at) values('heartbeat','heartbeat','0 * * * *',0,?)", "2026-05-01T00:00:00Z");
    await run(app.db, "insert into schedules(id,kind,cron,enabled) values('activity','activity','5 * * * *',1)");
    const rows = () => all(app.db, "select * from schedules order by id");
    const before = await rows(), config = readConfigDocument(app.home);
    const plan = await previewPresetApplication(app, "owner", "on-call");
    const rename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      // 改名是同步的，只有 SQLite 能在这里当场看事务写到哪了。
      if (dbBackend(app.db) === "sqlite") {
        expect(sync.one(app.db, "select enabled from schedules where id='heartbeat'")).toEqual({ enabled: 1 });
        expect(sync.one(app.db, "select enabled from schedules where id='activity'")).toEqual({ enabled: 0 });
        expect(sync.all(app.db, "select * from schedules").length).toBeGreaterThan(before.length);
      }
      throw new Error("配置写入失败");
    });
    syncBuiltinESMExports();
    try {
      await expect(() => applyPreset(app, "owner", "on-call", plan.revision)).rejects.toThrow("配置写入失败");
    } finally { rename.mockRestore(); syncBuiltinESMExports(); }
    expect(await rows()).toEqual(before);
    expect(readConfigDocument(app.home)).toEqual(config);
  } finally { app.db.close(); }
});

it("CLI 由已打开同一数据目录的本机服务应用，正在运行的定时器当场切换", async () => {
  const app = await testApp(await testHome());
  const server = Fastify();
  try {
    const fired: string[] = [];
    for (const id of ["heartbeat", "activity"]) {
      registerScheduleKind(id, () => fired.push(id));
      await run(app.db, "insert into schedules(id,kind,cron,enabled) values(?,?,?,?)", id, id, "* * * * * *", Number(id === "activity"));
    }
    server.get("/api/settings", () => ({ home: app.home }));
    server.addHook("onRequest", async req => Object.assign(req, { userId: "owner" }));
    registerPresetRoutes(server, app);
    const url = await server.listen({ port: 0, host: "127.0.0.1" });
    app.config.port = Number(new URL(url).port);
    const applied = vi.fn();
    server.server.on("request", req => { if (req.url?.endsWith("/apply")) applied(); });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-05-01T10:00:00Z"));
    await restartScheduler(app);
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => fired.length === 1);
    await rested();
    expect(fired).toEqual(["activity"]);
    const plan = await previewPresetApplication(app, "owner", "on-call");
    await applyCliPreset(app, "owner", "on-call", plan.revision);
    expect(applied).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    await until(() => fired.length === 2);
    await rested();
    expect(fired).toEqual(["activity", "heartbeat"]);
  } finally { app.db.close(); vi.useRealTimers(); await server.close(); }
});
