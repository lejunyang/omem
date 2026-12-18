// 飞书模块的配置声明（docs/v2/restructure/channels-config.md 2.4，L1b-5）：代发署名的缺省只有一个定义，
// 模块清单挂上配置声明后，飞书这段设置仍按字段合并保存、模块关着也照旧显示和保存（字段元数据等 L1d）。
import { readFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { configSchema } from "../../../src/core/config.ts";
import { channelsFields, DEFAULT_SIGNATURE } from "../../../src/kernel/config/channels.ts";
import { DEFAULT_SIGNATURE as larkSignature, larkConfig, larkConfigSchema, larkModuleConfig } from "../../../src/adapters/channels/lark/module/config.ts";
import { larkModule } from "../../../src/adapters/channels/lark/module.ts";
import { sectionByPath, settingsPatch, settingsView } from "../../../src/kernel/identity/settings-sections.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { testApp, testHome, testLarkConfig } from "../../helpers.ts";

afterEach(() => { syncModules({}); });

it("代发署名的缺省只有一个定义：字段、commands、整个 lark 三层缺省都引用它，飞书模块重导出同一个", () => {
  expect(larkSignature).toBe(DEFAULT_SIGNATURE);
  expect(configSchema.parse({ lark: { commands: { enabled: true } } }).lark.commands.signature).toBe(DEFAULT_SIGNATURE);
  expect(configSchema.parse({ lark: { enabled: true } }).lark.commands.signature).toBe(DEFAULT_SIGNATURE);
  expect(configSchema.parse({}).lark.commands.signature).toBe(DEFAULT_SIGNATURE);
  const source = readFileSync(new URL("../../../src/kernel/config/channels.ts", import.meta.url), "utf8");
  expect(source.split(JSON.stringify(DEFAULT_SIGNATURE)).length - 1).toBe(1);
  expect(source.match(/\bDEFAULT_SIGNATURE\b/g)).toHaveLength(4); // 定义一处，三层缺省各一处
  const lark = readFileSync(new URL("../../../src/adapters/channels/lark/module/config.ts", import.meta.url), "utf8");
  expect(lark).not.toContain(JSON.stringify(DEFAULT_SIGNATURE));
});

it("飞书清单的配置声明用核心的 schema；入口给的就是核心已解析的那一段，模块关着也照读、不再校验一遍", () => {
  expect(larkModule.config).toBe(larkModuleConfig);
  expect(larkModuleConfig).toMatchObject({ section: "channels", secretEnvKeys: ["appSecretEnv"], secretEnvLiterals: ["LARKSUITE_CLI_APP_SECRET"] });
  expect(larkConfigSchema).toBe(channelsFields.lark.unwrap());
  const config = configSchema.parse({ lark: { appId: "cli_demo", commands: { signature: "（示例署名）" } } });
  expect(larkConfig({ config })).toBe(config.lark);
  syncModules({ modules: { disabled: ["lark"] } });
  expect(larkConfig({ config })).toBe(config.lark);
  // A binding being set up may hold duplicate bot ids the schema refuses: read as it is, as `app.config.lark` was.
  const pending = { ...config, lark: { ...config.lark, bots: [{ id: "b1", appId: "cli_b1" }, { id: "b1", appId: "cli_b2" }] } } as typeof config;
  expect(larkConfig({ config: pending }).bots).toHaveLength(2);
});

it.each([{ off: [] as string[] }, { off: ["lark"] }])("飞书设置仍走核心的按字段保存，模块关着也照旧（关闭：$off）", ({ off }) => {
  syncModules({ modules: { disabled: off } });
  const config = configSchema.parse({ lark: { appId: "cli_demo", ownerOpenId: "ou_demo", commands: { enabled: true } } });
  expect(sectionByPath.lark).toBe("channels");
  const next = configSchema.parse(settingsPatch(config, { lark: { commands: { ...config.lark.commands, signature: "（示例署名）" } } }));
  expect(next.lark).toEqual({ ...config.lark, commands: { ...config.lark.commands, signature: "（示例署名）" } });
  expect(settingsView(config, s => s === "assistant", true)).toHaveProperty("lark.commands.signature", DEFAULT_SIGNATURE);
  expect(settingsView(config, s => s === "channels", true)).toHaveProperty("lark.appId", "cli_demo");
});

it("没被核心按字段拆开的模块设置仍走模块的路径：Telegram 关着时修改被拒", () => {
  syncModules({ modules: { disabled: ["telegram"] } });
  expect(sectionByPath).not.toHaveProperty("telegram");
  expect(() => settingsPatch(configSchema.parse({}), { telegram: { enabled: true } })).toThrow("模块已关闭：telegram");
});

it("测试助手在模块关闭时补全默认值并保持可写配置引用", () => {
  const app = testApp(testHome({ modules: { disabled: ["lark"] } }));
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
    raw.lark = { appId: "cli_replacement" };
    expect(testLarkConfig(app)).not.toBe(first);
    expect(testLarkConfig(app)).toMatchObject({ appId: "cli_replacement", commands: { signature: DEFAULT_SIGNATURE } });
  } finally { app.db.close(); }
});
