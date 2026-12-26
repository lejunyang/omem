// 本人沙箱屏蔽的环境变量（docs/v2/restructure/channels-config.md 2.4，L1b-5）：模块密钥改由模块配置元数据汇总，
// 核心只留 embeddings 的密钥。全开时和改前的写法逐项对照；关掉任一渠道模块，它的密钥照样不进沙箱。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { agentProfileSchema, configSchema, type Config } from "../../../../src/core/config.ts";
import { createUser } from "../../../../src/core/users.ts";
import { ownRun, sandboxSecretEnv } from "../../../../src/kernel/agent/run/own-run.ts";
import { ownSandboxEnv } from "../../../../src/kernel/agent/sandbox/own-sandbox.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { moduleSecretEnv } from "../../../../src/kernel/modules/config.ts";
import { modules, setModulesForTests, syncModules } from "../../../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../../../src/kernel/modules/manifest.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

afterEach(() => { syncModules({}); vi.unstubAllEnvs(); setSandboxSupportForTests(undefined); });

/** 改前 own-run.ts planRun 里的写法，原样抄来做对照。 */
const before = (config: Config) => [testLarkConfig({ config }).appSecretEnv, config.telegram.tokenEnv, config.onebot.tokenEnv,
  config.embeddings.provider === "openai" ? config.embeddings.apiKeyEnv : undefined, "LARKSUITE_CLI_APP_SECRET"].filter((s): s is string => !!s);
const after = (config: Config) => sandboxSecretEnv({ config });
const set = (names: string[]) => [...new Set(names)].sort();

// 自定义的变量名不带 TOKEN、SECRET 这类字样，免得被命令凭据的通用规则先去掉，看不出屏蔽清单本身的作用。
const custom = {
  lark: { appId: "cli_demo", appSecretEnv: "DEMO_LARK_APPKEY" },
  telegram: { tokenEnv: "DEMO_TG_BOTKEY" },
  onebot: { tokenEnv: "DEMO_QQ_BOTKEY" },
};
const configs: Record<string, object> = {
  "缺省": {},
  "飞书自定义密钥": { lark: custom.lark },
  "Telegram 自定义": { telegram: custom.telegram },
  "OneBot 配了 token": { onebot: custom.onebot },
  "三个渠道都自定义": custom,
  "embeddings 关": { ...custom, embeddings: { provider: "none", apiKeyEnv: "DEMO_EMBED_KEY" } },
  "embeddings 本地": { ...custom, embeddings: { provider: "local", apiKeyEnv: "DEMO_EMBED_KEY" } },
  "embeddings 插件": { ...custom, embeddings: { provider: "plugin:demo-embed:vectors", apiKeyEnv: "DEMO_EMBED_KEY" } },
};
const base: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin", HOME: "/home/demo", LANG: "C", KEEP_ME: "1",
  OMEM_LARK_APP_SECRET: "a", OMEM_TELEGRAM_TOKEN: "b", DEMO_LARK_APPKEY: "c", DEMO_TG_BOTKEY: "d", DEMO_QQ_BOTKEY: "e",
  LARKSUITE_CLI_APP_SECRET: "f", OPENAI_API_KEY: "g", DEMO_EMBED_KEY: "h",
};
const secrets = ["OMEM_LARK_APP_SECRET", "OMEM_TELEGRAM_TOKEN", "DEMO_LARK_APPKEY", "DEMO_TG_BOTKEY", "DEMO_QQ_BOTKEY", "LARKSUITE_CLI_APP_SECRET"];

it("模块全开：屏蔽清单和沙箱里能看到的环境变量与改前逐项相同", () => {
  // helpers.ts 引入了 App：模块清单已经加载，三个渠道模块都在。
  expect(modules().map(m => m.id)).toEqual(expect.arrayContaining(["lark", "telegram", "onebot"]));
  for (const [name, input] of Object.entries(configs)) {
    const config = configSchema.parse(input);
    expect(set(after(config)), name).toEqual(set(before(config)));
    expect(ownSandboxEnv(base, {}, after(config)), name).toEqual(ownSandboxEnv(base, {}, before(config)));
  }
  const env = ownSandboxEnv(base, {}, after(configSchema.parse(custom)));
  for (const key of secrets) expect(env, key).not.toHaveProperty(key);
  expect(env).toMatchObject({ KEEP_ME: "1", OPENAI_API_KEY: "g" });
});

it.each(["openai", "api"])("API embeddings（输入 %s）解析后是 api：只多屏蔽它的密钥，飞书模块开关都一样", provider => {
  const config = configSchema.parse({ ...custom, embeddings: { provider, url: "https://embed.example.com/v1", model: "demo-embed", apiKeyEnv: "DEMO_EMBED_KEY" } });
  expect(config.embeddings.provider).toBe("api");
  for (const disabled of [[], ["lark"]]) {
    syncModules({ modules: { disabled } });
    expect(set(after(config))).toEqual(set([...before(config), "DEMO_EMBED_KEY"]));
    const env = ownSandboxEnv(base, {}, after(config));
    expect(env).not.toHaveProperty("DEMO_EMBED_KEY");
    for (const key of secrets) expect(env, key).not.toHaveProperty(key);
    // 只少不多：改后的沙箱环境是改前的子集，差的正是这一个变量。
    const old = ownSandboxEnv(base, {}, before(config));
    expect(Object.keys(old).filter(key => !(key in env))).toEqual(["DEMO_EMBED_KEY"]);
    expect(Object.keys(env).every(key => key in old)).toBe(true);
  }
});

it.each(["none", "local"])("embeddings 为 %s 时不因它屏蔽 OPENAI_API_KEY", provider => {
  const config = configSchema.parse({ embeddings: { provider } });
  expect(after(config)).not.toContain("OPENAI_API_KEY");
  expect(ownSandboxEnv(base, {}, after(config))).toHaveProperty("OPENAI_API_KEY", "g");
});

it.each([{ off: ["lark"] }, { off: ["telegram"] }, { off: ["onebot"] }, { off: ["lark", "telegram", "onebot"] }])("关掉 $off：它的密钥仍在屏蔽清单里，不进沙箱", ({ off }) => {
  const config = configSchema.parse(custom);
  syncModules({ modules: { disabled: off } });
  expect(set(after(config))).toEqual(set(before(config)));
  const env = ownSandboxEnv(base, {}, after(config));
  for (const key of secrets) expect(env, key).not.toHaveProperty(key);
  expect(env).toMatchObject({ KEEP_ME: "1" });
});

it("模块密钥从原始段读字符串：关着的模块也算，不解析 schema，不是字符串的值跳过", () => {
  const sample: ModuleManifest = {
    id: "samplesecrets", label: "示例密钥",
    // 原值通不过这个 schema：汇总时若解析就会抛错。
    config: { schema: z.object({ keyEnv: z.number() }), section: "channels", secretEnvKeys: ["keyEnv", "countEnv", "missingEnv"], secretEnvLiterals: ["DEMO_FIXED_KEY"] },
  };
  const builtin = modules();
  try {
    setModulesForTests([...builtin, sample]);
    syncModules({ modules: { disabled: ["samplesecrets"] } });
    const config = Object.assign(configSchema.parse({}), { samplesecrets: { keyEnv: "DEMO_SAMPLE_KEY", countEnv: 3 } });
    const names = moduleSecretEnv({ config });
    expect(names).toEqual(expect.arrayContaining(["DEMO_SAMPLE_KEY", "DEMO_FIXED_KEY", "OMEM_LARK_APP_SECRET", "LARKSUITE_CLI_APP_SECRET", "OMEM_TELEGRAM_TOKEN"]));
    expect(names).not.toContain(3);
    expect(new Set(names).size).toBe(names.length);
    // 段整个不是对象时只剩固定变量名。
    Object.assign(config, { samplesecrets: "wrong" });
    expect(moduleSecretEnv({ config })).toContain("DEMO_FIXED_KEY");
    expect(moduleSecretEnv({ config })).not.toContain("DEMO_SAMPLE_KEY");
  } finally { setModulesForTests(null); }
});

it.skipIf(process.platform !== "linux")("本人和成员的运行在本人沙箱里拿同一份屏蔽清单，渠道模块关着也一样", async () => {
  const app = await testApp();
  const home = mkdtempSync(join(tmpdir(), "sandbox-secrets-"));
  vi.stubEnv("HOME", home);
  setSandboxSupportForTests({ ok: true, bwrap: "/bin/echo" });
  try {
    Object.assign(testLarkConfig(app), custom.lark);
    Object.assign(app.config.telegram, custom.telegram);
    Object.assign(app.config.onebot, custom.onebot);
    const member = await createUser(app, { id: "member-a", name: "小王" });
    app.config.agents.ownSandbox = { mode: "require", hidden: [], writable: [] };
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: "/bin/true" });
    const listed = async (userId: string) => (await ownRun(app, profile, join(home, "work"), false, null, { userId, kind: null })).box!.secretEnv;
    for (const disabled of [[], ["lark"], ["telegram"], ["onebot"]]) {
      syncModules({ modules: { disabled } });
      expect(set(await listed("owner"))).toEqual(set(before(app.config)));
      expect(await listed(member.id)).toEqual(await listed("owner"));
      expect(await listed(member.id)).toEqual(expect.arrayContaining(["DEMO_LARK_APPKEY", "DEMO_TG_BOTKEY", "DEMO_QQ_BOTKEY", "LARKSUITE_CLI_APP_SECRET"]));
    }
  } finally { app.db.close(); rmSync(app.home, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

it("模块清单还没加载时不给出屏蔽清单：宁可报错，也不让沙箱看到渠道密钥", async () => {
  const sync = await import("../../../../src/kernel/modules/sync.ts");
  const known = sync.modules();
  expect(known.length).toBeGreaterThan(0);
  sync.setKnownModules([]);
  try {
    expect(() => sandboxSecretEnv({ config: configSchema.parse({}) })).toThrow("模块清单还没加载");
  } finally { sync.setKnownModules(known); }
  expect(sandboxSecretEnv({ config: configSchema.parse({}) })).toEqual(expect.arrayContaining(["LARKSUITE_CLI_APP_SECRET"]));
});
