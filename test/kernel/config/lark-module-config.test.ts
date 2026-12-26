// L1d: validate active settings through the adapter; retain disabled raw settings on disk.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { configSchema, loadConfig } from "../../../src/core/config.ts";
import { DEFAULT_SIGNATURE, larkConfig, larkSectionSchema, larkConfigSchema, larkModuleConfig } from "../../../src/adapters/channels/lark/module/config.ts";
import { larkModule } from "../../../src/adapters/channels/lark/module.ts";
import { changedSettings, ownerSettings, sectionByPath, settingsPatch, settingsView } from "../../../src/kernel/identity/settings-sections.ts";
import { moduleSecretEnv } from "../../../src/kernel/modules/config.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp, testHome, testLarkConfig } from "../../helpers.ts";

afterEach(() => { syncModules({}); });

it("飞书模块的代发署名在字段、commands 与整段三个层次补齐", () => {
  expect(larkSectionSchema.parse({ commands: { enabled: true } }).commands.signature).toBe(DEFAULT_SIGNATURE);
  expect(larkSectionSchema.parse({ enabled: true }).commands.signature).toBe(DEFAULT_SIGNATURE);
  expect(larkSectionSchema.parse(undefined).commands.signature).toBe(DEFAULT_SIGNATURE);
  const source = readFileSync(new URL("../../../src/adapters/channels/lark/module/config.ts", import.meta.url), "utf8");
  expect(source.split(JSON.stringify(DEFAULT_SIGNATURE)).length - 1).toBe(1);
  expect(source.match(/\bDEFAULT_SIGNATURE\b/g)).toHaveLength(4);
  expect(readFileSync(new URL("../../../src/kernel/config/channels.ts", import.meta.url), "utf8")).not.toContain("DEFAULT_SIGNATURE");
});

it("运行中的飞书配置只做第一次校验，保留设置向导的就地修改", () => {
  expect(larkModule.config).toBe(larkModuleConfig);
  expect(larkModuleConfig).toMatchObject({ schema: larkConfigSchema, section: "channels", secretEnvKeys: [{ key: "appSecretEnv", defaultName: "OMEM_LARK_APP_SECRET" }], secretEnvLiterals: ["LARKSUITE_CLI_APP_SECRET"] });
  const config = configSchema.parse({ lark: { appId: "cli_demo" } });
  const value = larkConfig({ config });
  expect(value).toMatchObject({ appId: "cli_demo", commands: { signature: DEFAULT_SIGNATURE } });
  const [first, second] = [{ id: "demo", appId: "cli_a" }, { id: "demo", appId: "cli_b" }].map(x => ({ ...x, agent: "", enabled: false }));
  value.bots.push(first!, second!);
  expect(larkConfig({ config })).toBe(value);
  expect(value.bots).toHaveLength(2);
  expect(() => larkConfig({ config: configSchema.parse({ lark: { capture: { mode: 42 } } }) })).toThrow();
});

it("模块贡献的权限只显示获准字段且保留按字段编辑", () => {
  const config = configSchema.parse({ lark: { appId: "cli_demo", ownerOpenId: "ou_demo", commands: { enabled: true } } });
  expect(sectionByPath.lark).toBe("channels");
  expect(sectionByPath["lark.capture"]).toBe("knowledge");
  const commands = { ...larkConfig({ config }).commands, signature: "（示例署名）" };
  const next = configSchema.parse(settingsPatch(config, { lark: { commands } }));
  expect(larkConfig({ config: next })).toEqual({ ...larkConfig({ config }), commands });
  expect(settingsView(config, s => s === "assistant", false)).toHaveProperty("lark.commands.signature", DEFAULT_SIGNATURE);
  expect(settingsView(config, () => true, false).lark).toMatchObject({ defaultSpace: "personal" });
  for (const field of ["ownerOpenId", "appSecretEnv", "appId", "bots", "capture", "knowledge"]) {
    expect(settingsView(config, () => true, false)).not.toHaveProperty("lark." + field);
  }
  for (const patch of [{ ownerOpenId: "ou_other" }, { capture: { space: "other" } }, { knowledge: { direction: "其他" } }]) {
    const changed = configSchema.parse(settingsPatch(config, { lark: patch }));
    expect(() => changedSettings(config, changed, s => s === "channels" || s === "knowledge", false)).toThrow("没有修改设置");
  }
  const enabled = configSchema.parse(settingsPatch(config, { lark: { enabled: true } }));
  expect(changedSettings(config, enabled, s => s === "channels", false)).toEqual({ channels: ["lark.enabled"] });
});

it("关闭模块时不解析畸形原值；保存其他设置保持原样，恢复启用后必须校验", async () => {
  const value = { enabled: "invalid", future: { data: ["保留"] }, mentions: { enabled: false } };
  const home = await testHome({ modules: { disabled: ["lark"] }, lark: value });
  const app = await testApp(home);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    expect(app.config.mentions.enabled).toBe(false);
    expect(sectionByPath).not.toHaveProperty("lark");
    expect(ownerSettings).not.toContain("lark.ownerOpenId");
    expect(() => larkConfig(app)).toThrow(); // the malformed section, not the switch
    const update = await server.inject({ method: "PUT", url: "/api/settings", payload: { language: "en" } });
    expect(update.statusCode, update.body).toBe(200);
    expect(update.json().config).not.toHaveProperty("lark");
    const reject = await server.inject({ method: "PUT", url: "/api/settings", payload: { lark: { enabled: false } } });
    expect(reject.statusCode).toBe(400);
    const preserved = { enabled: "invalid", future: { data: ["保留"] } };
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).lark).toEqual(preserved);
    expect(loadConfig(home)).toHaveProperty("lark", preserved);
    syncModules({});
    expect(sectionByPath).toHaveProperty("lark");
    expect(ownerSettings).toContain("lark.ownerOpenId");
    expect(() => larkConfig(app)).toThrow();
  } finally { await server.close(); app.db.close(); }
});

it("飞书关闭且原始段不完整时仍屏蔽缺省密钥；自定义变量名按原值处理", () => {
  syncModules({ modules: { disabled: ["lark"] } });
  for (const lark of [undefined, "invalid", { enabled: "invalid" }, { appSecretEnv: 7 }]) {
    const config = configSchema.parse({ lark });
    expect(moduleSecretEnv({ config })).toEqual(expect.arrayContaining(["OMEM_LARK_APP_SECRET", "LARKSUITE_CLI_APP_SECRET"]));
    expect((config as Record<string, unknown>).lark).toBe(lark);
  }
  const names = moduleSecretEnv({ config: configSchema.parse({ lark: { enabled: "invalid", appSecretEnv: "DEMO_APPKEY" } }) });
  expect(names).toContain("DEMO_APPKEY");
  expect(names).not.toContain("OMEM_LARK_APP_SECRET");
});

it("没被核心按字段拆开的模块设置仍走模块的路径：Telegram 关着时修改被拒", () => {
  syncModules({ modules: { disabled: ["telegram"] } });
  expect(sectionByPath).not.toHaveProperty("telegram");
  expect(() => settingsPatch(configSchema.parse({}), { telegram: { enabled: true } })).toThrow("模块已关闭：telegram");
});

it("测试助手在模块关闭时补全默认值并保持可写配置引用", async () => {
  const app = await testApp(await testHome({ modules: { disabled: ["lark"] } }));
  try {
    syncModules(app.config);
    const raw = app.config as unknown as Record<string, unknown>;
    delete raw.lark;
    const first = testLarkConfig(app);
    expect(first.commands.signature).toBe(DEFAULT_SIGNATURE);
    expect(first.enabled).toBe(false);
    expect(raw.lark).toBe(first);
    first.commands.signature = "（测试署名）";
    expect(testLarkConfig(app)).toBe(first);
    expect(testLarkConfig(app).commands.signature).toBe("（测试署名）");
    syncModules({});
    expect(larkConfig(app)).toBe(first);
    raw.lark = { appId: "cli_replacement" };
    expect(testLarkConfig(app)).not.toBe(first);
    expect(testLarkConfig(app)).toMatchObject({ appId: "cli_replacement", commands: { signature: DEFAULT_SIGNATURE } });
  } finally { app.db.close(); }
});
