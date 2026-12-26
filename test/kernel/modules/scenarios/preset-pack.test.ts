import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import Fastify from "fastify";
import YAML from "yaml";
import { afterEach, expect, it, vi } from "vitest";
import { presets } from "../../../../src/app/presets.ts";
import { App } from "../../../../src/core/app.ts";
import { all } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { closeVault, connectionSecrets, getConnection, storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { pluginCommands } from "../../../../src/kernel/modules/cli/plugins.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { registerPluginRoutes } from "../../../../src/kernel/modules/plugins/http.ts";
import { installPlugin } from "../../../../src/kernel/modules/plugins/install.ts";
import { packPlugin } from "../../../../src/kernel/modules/plugins/pack.ts";
import { dataPluginsDir, forgetPlugin, getPlugin, reloadPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { ensureDefaultSchedules } from "../../../../src/kernel/runs/scheduler.ts";
import { testHome, writeHomeConfig } from "../../../helpers.ts";

const hasPreset = (id: string) => presets.some(p => p.id === id);
const appHomes = new Set<App>();
const config = { modules: { disabled: ["items", "lark"] }, context: { disabled: ["definitions"] }, timezone: "Asia/Shanghai" };
async function setup(settings = {}) {
  const home = await testHome(settings, "omem-preset-pack-");
  const app = await App.open(home);
  appHomes.add(app);
  return app;
}
const yaml = (dir: string) => YAML.parse(readFileSync(join(dir, "plugin.yaml"), "utf8"));
const file = (dir: string) => join(dir, "preset.json");
const readPreset = (dir: string) => JSON.parse(readFileSync(file(dir), "utf8"));
function external(app: App, id: string, scenario: unknown, raw?: string) {
  const dir = join(app.home, id);
  mkdirSync(dir);
  writeFileSync(join(dir, "plugin.yaml"), YAML.stringify({ id, name: "外部夹具包", scenario }));
  if (raw !== undefined) writeFileSync(file(dir), raw);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of appHomes) {
    for (const id of ["scenecore", "scenehttp"]) forgetPlugin(id);
    closeVault(app.home);
    app.db.close();
    rmSync(app.home, { recursive: true, force: true, maxRetries: 2 });
  }
  appHomes.clear();
  syncModules({});
});

it("旧版场景包没有预设文件、安装返回也没有新增提示；仅声明依赖时不产生预设文件", async () => {
  const app = await setup();
  const legacy = await packPlugin(app, { id: "oldstyle", name: "旧场景包" });
  expect(yaml(legacy.dir)).not.toHaveProperty("scenario");
  expect(existsSync(file(legacy.dir))).toBe(false);
  const old = await installPlugin(app, legacy.dir);
  expect(old).not.toHaveProperty("warnings");
  expect(old).not.toHaveProperty("presetId");
  const needs = await packPlugin(app, { id: "needpages", name: "需要页面", requireContext: ["pages", "pages"] });
  expect(yaml(needs.dir).scenario).toEqual({ requires: { context: ["pages"] } });
  expect(existsSync(file(needs.dir))).toBe(false);
  expect(await installPlugin(app, needs.dir)).not.toHaveProperty("warnings");
});

it("导出只留下白名单预设引用和去重 ID；安装并加载都不改配置、定时、主体、凭据或启停", async () => {
  const app = await setup(config);
  await ensureDefaultSchedules(app);
  const member = await createUser(app, { id: "fixture-member", name: "合成私人用户" });
  const connection = await storeConnection(app, { userId: member.id, provider: "fixture", accountId: "unshared-fixture-account",
    accountName: "夹具连接", scopes: ["read"], accessToken: "synthetic-vault-access", refreshToken: "synthetic-vault-refresh" });
  setKey(app.home, "demo", "synthetic-key-never-export");
  const state = async () => ({
    config: readFileSync(join(app.home, "config.json")),
    schedules: await all(app.db, "select * from schedules order by id"),
    users: await all(app.db, "select * from users order by id"),
    memberships: await all(app.db, "select * from space_members order by space_id,user_id"),
    connection: await getConnection(app, connection.id),
    connectionSecret: await connectionSecrets(app, connection.id),
    keys: readFileSync(join(app.home, "secrets", "ai-keys.json")),
  });
  const before = await state();
  const packed = await packPlugin(app, {
    id: "scenecore", name: "研发夹具", presetId: "team-development",
    requireModules: ["flows", "wiki", "flows"], requireContext: ["definitions", "flows", "pages", "flows"],
  }, hasPreset);
  expect(packed.warnings).toEqual([]);
  expect(yaml(packed.dir).scenario).toEqual({ preset: "preset.json", requires: {
    modules: ["flows", "wiki"], context: ["definitions", "flows", "pages"],
  } });
  expect(readPreset(packed.dir)).toEqual({ schemaVersion: 1, presetId: "team-development" });
  expect(readFileSync(file(packed.dir), "utf8")).not.toMatch(/synthetic-|合成私人用户|Asia\/Shanghai|settings|connection|unshared-fixture-account/);
  const installed = await installPlugin(app, packed.dir, { presetExists: hasPreset });
  expect(installed.presetId).toBe("team-development");
  expect(installed.warnings).toEqual(["场景包所需模块未开启：flows", "场景包所需知识种类未开启：definitions、flows"]);
  expect(readPreset(installed.dir)).toEqual(readPreset(packed.dir));
  await reloadPlugin(app, installed.id);
  expect(getPlugin(installed.id).trust).toBe("none");
  expect(await state()).toEqual(before);

  writeHomeConfig(app.home, {});
  syncModules({});
  const opened = await installPlugin(app, packed.dir, { presetExists: hasPreset });
  expect(opened.replaced).toBe(true);
  expect(opened).not.toHaveProperty("warnings");
});

it("收件方遇到未知版本依赖只提示，不让未知预设成为可应用项", async () => {
  const app = await setup();
  const dir = external(app, "futurepack", { preset: "preset.json", requires: {
    modules: ["future-module", "future-module"], context: ["future-kind"],
  } }, '{"schemaVersion":1,"presetId":"future-preset"}');
  const installed = await installPlugin(app, dir, { presetExists: hasPreset });
  expect(installed).not.toHaveProperty("presetId");
  expect(installed.warnings).toEqual([
    "当前版本没有该场景包引用的内置预设",
    "当前版本缺少场景包声明的 1 个模块",
    "当前版本缺少场景包声明的 1 个知识种类",
  ]);
  expect(existsSync(installed.dir)).toBe(true);
});

it("导出拒绝任意预设、机器路径、账号和未知 ID，不写包", async () => {
  const app = await setup();
  const base = { id: "deniedpack", name: "不应写入" };
  for (const patch of [
    { presetId: "secret-token-fixture" }, { presetId: "../preset.json" }, { presetId: "/tmp/preset.json" },
    { requireModules: ["custom-account"] }, { requireContext: ["local-connection"] }, { requireContext: ["someone@example.test"] },
  ]) {
    await expect(() => packPlugin(app, { ...base, ...patch, allow: ["preset.json"] }, hasPreset)).rejects.toThrow();
    expect(existsSync(join(app.home, "plugins-out", base.id))).toBe(false);
  }
  await expect(() => packPlugin(app, { ...base, presetId: "personal-notes" })).rejects.toThrow("只能引用当前版本的内置预设");
});

it("导入早于安装拒绝无效相对/绝对路径、任意配置字段、缺文件、过大文件和密钥文本", async () => {
  const app = await setup();
  for (const [i, fixture] of [
    [{ preset: "../preset.json" }, "{}"],
    [{ preset: "/tmp/preset.json" }, "{}"],
    [{ preset: "preset.json", connections: { token: "private-fixture" } }, "{}"],
    [{ preset: "preset.json" }, '{"schemaVersion":1,"presetId":"personal-notes","token":"private-fixture"}'],
    [{ preset: "preset.json" }, '{"schemaVersion":1,"presetId":"private user@example.test"}'],
    [{ preset: "preset.json" }, '{"schemaVersion":2,"presetId":"personal-notes"}'],
    [{ preset: "preset.json" }, undefined],
    [{ preset: "preset.json" }, " ".repeat(1000) + '{"schemaVersion":1,"presetId":"personal-notes"}'],
  ].entries()) {
    const id = "badscenario" + i;
    const dir = external(app, id, fixture[0], fixture[1] as string | undefined);
    await expect(installPlugin(app, dir, { presetExists: hasPreset })).rejects.toThrow();
    expect(existsSync(join(dataPluginsDir(app), id))).toBe(false);
  }
});

it.skipIf(process.platform === "win32")("不读取指向包外文件的 preset 符号链接", async () => {
  const app = await setup();
  const outside = join(app.home, "outside.json");
  writeFileSync(outside, '{"schemaVersion":1,"presetId":"personal-notes"}');
  const dir = external(app, "presetsym", { preset: "preset.json" });
  symlinkSync(outside, file(dir));
  await expect(installPlugin(app, dir, { presetExists: hasPreset })).rejects.toThrow("不能含符号链接");
  expect(existsSync(join(dataPluginsDir(app), "presetsym"))).toBe(false);
});

it("通过已有 CLI 与 HTTP 的宿主只读注入传递预设 ID，安装结果只建议应用", async () => {
  const app = await setup(config);
  const program = () => {
    const p = new Command();
    pluginCommands(p, () => app, hasPreset);
    return p.exitOverride();
  };
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  await program().parseAsync(["plugin", "pack", "--id", "scenecli", "--name", "CLI 夹具", "--preset", "on-call", "--requires-modules", "flows,flows", "--requires-context", "definitions"], { from: "user" });
  const cliDir = join(app.home, "plugins-out", "scenecli");
  expect(readPreset(cliDir)).toEqual({ schemaVersion: 1, presetId: "on-call" });
  await program().parseAsync(["plugin", "install", cliDir], { from: "user" });
  expect(log.mock.calls.map(args => String(args[0])).join("\n")).toContain("可选预设：on-call（未应用）");

  const server = Fastify();
  registerPluginRoutes(server, app, () => "owner", hasPreset);
  try {
    const result = await server.inject({ method: "POST", url: "/api/plugins/pack", payload: {
      id: "scenehttp", name: "HTTP 夹具", presetId: "personal-notes", requireContext: ["definitions"],
    } });
    expect(result.statusCode, result.body).toBe(200);
    const installed = await server.inject({ method: "POST", url: "/api/plugins/install", payload: { source: result.json().dir } });
    expect(installed.statusCode, installed.body).toBe(200);
    expect(installed.json()).toMatchObject({ presetId: "personal-notes", warnings: ["场景包所需知识种类未开启：definitions"] });
    expect(JSON.parse(readFileSync(join(app.home, "config.json"), "utf8"))).not.toHaveProperty("presetId");
  } finally { await server.close(); }
});
