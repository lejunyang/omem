import { Command } from "commander";
import Fastify from "fastify";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { presetsCommands } from "../../../src/app/cli-presets.ts";
import { registerPresetRoutes } from "../../../src/app/http/presets.ts";
import { applyPreset, listPresets, previewPresetApplication } from "../../../src/app/preset-apply.ts";
import { presetScheduleDefinition } from "../../../src/app/presets.ts";
import { configPath, editConfigDocument, readConfigDocument } from "../../../src/core/config.ts";
import { one, run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { HttpError } from "../../../src/core/util.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { consumePresetScheduleIntent, presetScheduleIntentKey } from "../../../src/kernel/runs/preset-schedules.ts";
import { ensureDefaultSchedules } from "../../../src/kernel/runs/scheduler.ts";
import { testApp, testHome } from "../../helpers.ts";

afterEach(() => { vi.restoreAllMocks(); syncModules({}); });

it("管理员只能按仍匹配的预览应用；不发布内部补丁或凭据，也不改运行中的配置/定时", async () => {
  const home = testHome({
    embeddings: { provider: "api", apiKeyEnv: "FIXTURE_PRIVATE_REF" },
    modules: { disabled: ["lark", "future-module-id"] },
    lark: { enabled: "fixture-invalid-disabled-channel", appSecret: "fixture-private" },
  });
  const app = testApp(home);
  const server = Fastify();
  try {
    createUser(app, { id: "project-admin", name: "示例管理员", role: "member" });
    ensureDefaultSchedules(app);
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

    run(app.db, "update schedules set enabled=0 where id='heartbeat'");
    expect((await send("owner", "apply", { revision: preview.json().revision })).statusCode).toBe(409);
    expect(original()).toBe(before);
    const next = (await send("owner", "preview")).json();
    const response = await send("owner", "apply", { revision: next.revision });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ presetId: id, status: "saved", pendingSchedules: true, requiresRestart: true });
    expect(app.config.embeddings.provider).toBe("api");
    expect(one(app.db, "select enabled from schedules where id='item-sweep'")).toEqual({ enabled: 1 });
    expect(readConfigDocument(home)).toMatchObject({
      embeddings: { provider: "none", apiKeyEnv: "FIXTURE_PRIVATE_REF" }, lark: { appSecret: "fixture-private" },
      modules: { disabled: expect.arrayContaining(["lark", "future-module-id"]) },
    });
    const pending = await send("owner", "");
    expect(pending.json()).toMatchObject({ pendingSchedules: true, receipt: null });
    expect(pending.body).not.toContain(presetScheduleIntentKey);
  } finally { await server.close(); app.db.close(); }
});

it("CLI 要求预览版本；只保存同一份意图，重启消费后再应用是无改动", async () => {
  const home = testHome();
  const app = testApp(home);
  ensureDefaultSchedules(app);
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
  // This is the real configuration writer's lock, not a mock or a route-level flag.
  const lock = configPath(home) + ".write-lock";
  writeFileSync(lock, "", { flag: "wx" });
  try { await expect(invoke()).rejects.toMatchObject({ status: 409 }); }
  finally { unlinkSync(lock); }
  await invoke();
  expect(String(printed.mock.lastCall?.[0])).toContain("下次启动");

  const opened = testApp(home);
  try {
    const raw = readConfigDocument(home);
    expect(listPresets(opened, "owner").pendingSchedules).toBe(true);
    const consumed = consumePresetScheduleIntent(opened.db, raw[presetScheduleIntentKey], presetScheduleDefinition);
    expect(consumed?.applied.length).toBeGreaterThan(0);
    expect(listPresets(opened, "owner")).toMatchObject({ pendingSchedules: false, receipt: { skipped: [] } });
    const current = previewPresetApplication(opened, "owner", "on-call");
    expect(current.status).toBe("unchanged");
    const before = readFileSync(configPath(home), "utf8");
    expect(applyPreset(opened, "owner", "on-call", current.revision)).toMatchObject({ status: "unchanged", requiresRestart: false });
    expect(readFileSync(configPath(home), "utf8")).toBe(before);
  } finally { opened.db.close(); }
});

it("只把旧授权的通用提醒纳入预览，不迁移、不回显授权配置；生效模块 schema 失败安全退出", () => {
  const home = testHome({
    lark: { appId: "fixture-app", enabled: "fixture-invalid", mentions: { reply: { p2p: "auto" } } },
  });
  // Booting this fixture is unnecessary: testApp loads the core config without starting the independently parsed modules.
  const app = testApp(home);
  try {
    const old = previewPresetApplication(app, "owner", "on-call");
    expect(old.warnings).toEqual(["existing-reply-authorization"]);
    expect(JSON.stringify(old)).not.toContain("fixture-app");
    expect(readConfigDocument(home)).toMatchObject({ lark: { mentions: { reply: { p2p: "auto" } } } });
    const before = readFileSync(configPath(home), "utf8");
    expect(() => applyPreset(app, "owner", "on-call", old.revision)).toThrow("模块 lark");
    expect(readFileSync(configPath(home), "utf8")).toBe(before);
    editConfigDocument(home, raw => { delete raw.lark; return { changed: true, result: null }; });
    expect(previewPresetApplication(app, "owner", "on-call").revision).not.toBe(old.revision);
    expect(() => applyPreset(app, "owner", "on-call", old.revision)).toThrow("重新预览");
    // No connection is attempted. A later process must reopen the selected library before comparing its cron rows.
    editConfigDocument(home, raw => {
      raw.database = { backend: app.config.database.backend === "postgres" ? "sqlite" : "postgres" };
      return { changed: true, result: null };
    });
    expect(() => previewPresetApplication(app, "owner", "on-call")).toThrow("重新打开该库");
  } finally { app.db.close(); }
});

it("同名同类的空间定时阻止整个预设，只回显标准任务 ID 和冲突类型", () => {
  const home = testHome();
  const app = testApp(home);
  try {
    run(app.db, "insert into schedules(id,kind,cron,space_id,config,enabled) values(?,?,?,?,?,?)",
      "heartbeat", "heartbeat", "3 7 * * *", "demo-private-space", '{"note":"fixture-private-value"}', 1);
    const before = readFileSync(configPath(home), "utf8");
    const prior = one(app.db, "select * from schedules where id='heartbeat'");
    const plan = previewPresetApplication(app, "owner", "personal-notes");
    expect(plan.status).toBe("blocked");
    expect(plan.conflicts).toContainEqual({ phase: "schedules", path: "heartbeat", code: "schedule-space", blocking: true });
    expect(plan.changes.some(change => change.phase === "schedules" && change.path === "heartbeat")).toBe(false);
    expect(JSON.stringify(plan)).not.toMatch(/demo-private-space|fixture-private-value|3 7 \*/);
    expect(() => applyPreset(app, "owner", "personal-notes", plan.revision)).toThrow("存在阻止应用的冲突");
    expect(one(app.db, "select * from schedules where id='heartbeat'")).toEqual(prior);
    expect(readFileSync(configPath(home), "utf8")).toBe(before);
  } finally { app.db.close(); }
});
