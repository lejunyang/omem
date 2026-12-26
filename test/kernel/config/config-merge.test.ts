import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { configSchema, loadConfig, mergeConfig, prepareConfigSave, saveConfig } from "../../../src/core/config.ts";
import { groupItems } from "../../../src/kernel/agent/prompt/ai-policy.ts";
import { changedSettings, settingsPatch } from "../../../src/kernel/identity/settings-sections.ts";
import { savePluginConfig, savePluginEnabled } from "../../../src/kernel/modules/plugins/settings.ts";
import { dropPeerAgents } from "../../../src/kernel/peers/peers.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

it("不同实例不共用默认的对象和列表，省略整段或只写部分字段都一样", () => {
  const policy = { id: "example", name: "示例", backends: ["example"], probe: { url: "https://example.com" } };
  for (const input of [{}, { agents: { networkPolicies: [policy] }, guard: {}, materials: {}, feedback: {}, mentions: {}, media: {} }]) {
    const first = configSchema.parse(input), second = configSchema.parse(input);
    const shared: string[] = [];
    function compare(a: unknown, b: unknown, path: string) {
      if (!a || typeof a !== "object" || !b || typeof b !== "object") return;
      if (a === b) shared.push(path);
      else for (const [key, child] of Object.entries(a)) compare(child, (b as Record<string, unknown>)[key], path + "." + key);
    }
    compare(first, second, "config");
    expect(shared).toEqual([]);
    expect(first.materials.judge).not.toBe(first.guard.judge);
  }
});

it("配置文件只写了一部分时，保存无关设置不改变决策门槛", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-partial-config-"));
  writeFileSync(join(home, "config.json"), "{}");
  const config = loadConfig(home);
  expect(config.ai.decision.thresholds).toBeDefined();
  const next = { ...config, language: "en" };
  const changes = await saveConfig(next, home, candidate => changedSettings(config, candidate, section => section === "system", false));
  expect(changes).toEqual({ system: ["language"] });
  expect(next.ai.decision).toEqual(config.ai.decision);
  expect(next.ai.decision).toEqual(loadConfig(home).ai.decision);
});

it("merges only what changed since loading", () => {
  const base = { a: 1, b: { c: 2, d: [1] }, e: { f: 1 } };
  const ours = { a: 1, b: { c: 3, d: [1] }, e: {} };
  const theirs = { a: 5, b: { c: 2, d: [1, 2] }, e: { f: 1, g: 2 }, x: true };
  expect(mergeConfig(base, ours, theirs)).toEqual({ a: 5, b: { c: 3, d: [1, 2] }, e: { g: 2 }, x: true });
});

it("保存插件设置时合并外部修改，保留未变的对象，过期的同项写入仍被拒绝", async () => {
  const app = await testApp();
  try {
    const { config, home } = app;
    await saveConfig(config, home);
    const { agents, notify } = config;
    const path = join(home, "config.json");
    const disk = JSON.parse(readFileSync(path, "utf8"));
    disk.plugins = { ...disk.plugins, icons: { other: "star" } };
    disk.notify = { ...disk.notify, quietStart: 20 };
    writeFileSync(path, JSON.stringify(disk));
    const stale = prepareConfigSave({ ...config, plugins: { ...config.plugins, icons: { demo: "mail" } } }, home);
    await savePluginConfig(app, { icons: { demo: "book" } });
    expect(config.notify).not.toBe(notify);
    expect(config.notify.quietStart).toBe(20);
    expect(config.plugins.icons).toEqual({ other: "star", demo: "book" });
    expect(config.agents).toBe(agents);
    await expect(stale.write()).rejects.toMatchObject({ status: 409 });
    expect(loadConfig(home).plugins).toEqual(config.plugins);
  } finally { app.db.close(); }
});

it("同一轮停用两个不同插件，两项都能保存", async () => {
  const app = await testApp();
  try {
    await Promise.all([savePluginEnabled(app, "first", false), savePluginEnabled(app, "second", false)]);
    expect(app.config.plugins.disabled).toEqual(["first", "second"]);
    expect(loadConfig(app.home).plugins).toEqual(app.config.plugins);
  } finally { app.db.close(); }
});

it("取消借用设备后端时同时停用插件，两项都生效，原来的角色表不被改写", async () => {
  const app = await testApp();
  try {
    const { agents, notify } = app.config;
    agents.profiles = [{ id: "demo", transport: "acp", command: "omem", args: [], env: {}, idleTimeoutMs: 600_000, peer: { id: "desk", agent: "demo" } }];
    agents.roles = { assistant: "demo", reviewer: "other" };
    agents.default = "demo";
    agents.fallback = [{ profile: "other" }, { profile: "demo" }];
    await saveConfig(app.config, app.home);
    await Promise.all([dropPeerAgents(app, p => p.id === "desk"), savePluginEnabled(app, "example", false)]);
    for (const config of [app.config, loadConfig(app.home)]) {
      expect(config.plugins.disabled).toEqual(["example"]);
      expect(config.agents).toMatchObject({ profiles: [], roles: { reviewer: "other" }, fallback: [{ profile: "other" }] });
      expect(config.agents.default).toBeUndefined();
      expect(config.agents.roles.assistant).toBeUndefined();
    }
    expect(agents.roles.assistant).toBe("demo");
    expect(app.config.notify).toBe(notify);
  } finally { app.db.close(); }
});

it("preserves API key limits for older settings clients and lets the owner clear them explicitly", () => {
  const config = configSchema.parse({ ai: { providers: [{ id: "example", kind: "ark", limits: { rpm: 1 } }] } });
  const edit = { id: "example", kind: "ark", name: "方舟" };
  const patch = (provider: object) => configSchema.parse(settingsPatch(config, { ai: { providers: [provider] } })).ai.providers[0];
  expect(patch(edit)).toMatchObject({ name: "方舟", limits: { rpm: 1 } });
  expect(patch({ ...edit, limits: { tpm: 100 } }).limits).toEqual({ tpm: 100 });
  expect(patch({ ...edit, limits: null }).limits).toBeUndefined();
});

it("决策模型默认用原来的模型池，分级默认全体一致，精读预判默认抽查 5%", () => {
  const config = configSchema.parse({ ai: { providers: [{ id: "example", kind: "openai" }] } });
  expect(config.ai.decision).not.toHaveProperty("tiers");
  expect(config.ai.decision).not.toHaveProperty("routes");
  expect(config.ingest.precheckAudit).toBe(0.05);
  const model = { provider: "example", model: "small" };
  const decision = {
    tiers: { tiny: { models: [model], shadow: [{ ...model, model: "candidate" }] }, small: { models: [model], agree: "any" } },
    routes: { "ingest-precheck": ["tiny", "small"] },
  };
  const saved = configSchema.parse(settingsPatch(config, { ai: { decision }, ingest: { precheckAudit: 0 } }));
  expect(saved.ai.decision).toMatchObject(decision);
  expect(saved.ai.decision.tiers?.tiny.agree).toBe("all");
  expect(saved.ingest.precheckAudit).toBe(0);
  expect(configSchema.safeParse({ ingest: { precheckAudit: 1.1 } }).success).toBe(false);
});

it("决策分级校验指出缺少接入点的模型和引用了未配置级的任务", () => {
  const models = [{ provider: "missing", model: "small" }];
  const result = configSchema.safeParse({ ai: { decision: {
    tiers: { tiny: { models, shadow: models } }, routes: { watch: ["tiny", "unknown"] },
  } } });
  expect(result.error?.issues).toMatchObject([
    { path: ["ai", "decision", "tiers", "tiny", "models", 0, "provider"], message: expect.stringContaining("missing") },
    { path: ["ai", "decision", "tiers", "tiny", "shadow", 0, "provider"], message: expect.stringContaining("missing") },
    { path: ["ai", "decision", "routes", "watch", 1], message: expect.stringContaining("unknown") },
  ]);
});

it("精读默认等安静 30 分钟，读旧配置时沿用指定的等待时间，显式的新键优先", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-ingest-config-"));
  const fresh = loadConfig(home);
  expect(fresh.ingest).toMatchObject({ quietMinutes: 30, maxWaitMinutes: 180, chatLines: 300, chatChars: 30_000 });
  await saveConfig(fresh, home);
  expect(loadConfig(home).ingest).toEqual(fresh.ingest);

  writeFileSync(join(home, "config.json"), JSON.stringify({ ingest: { chatWaitMinutes: 12 } }));
  const legacy = loadConfig(home);
  expect(legacy.ingest.quietMinutes).toBe(12);
  legacy.ingest.quietMinutes = 25;
  legacy.ingest.maxWaitMinutes = 120;
  await saveConfig(legacy, home);
  expect(loadConfig(home).ingest).toMatchObject({ quietMinutes: 25, maxWaitMinutes: 120, chatWaitMinutes: 12 });
});

it("精读按档位配置，常规档逐项沿用实例的等待时间", () => {
  const tiers = (ingest: object) => configSchema.parse({ ingest }).ingest.tiers;
  expect(tiers({})).toEqual({
    demoteAfterEmpty: 3,
    storeAfterEmpty: 10,
    follow: { quietMinutes: 10, maxWaitMinutes: 30, maxRunsPerDay: 12 },
    normal: { quietMinutes: 30, maxWaitMinutes: 180, maxRunsPerDay: 6 },
    digest: { quietMinutes: 240, maxWaitMinutes: 720, maxRunsPerDay: 2 },
  });
  expect(tiers({ tiers: { demoteAfterEmpty: 0 } }).demoteAfterEmpty).toBe(0);
  expect(tiers({ tiers: { storeAfterEmpty: 0 } }).storeAfterEmpty).toBe(0);
  expect(tiers({ chatWaitMinutes: 9 }).normal.quietMinutes).toBe(9);
  expect(tiers({ quietMinutes: 8, chatWaitMinutes: 9, maxWaitMinutes: 45 }).normal)
    .toEqual({ quietMinutes: 8, maxWaitMinutes: 45, maxRunsPerDay: 6 });
  expect(tiers({ quietMinutes: 8, maxWaitMinutes: 45, tiers: { normal: { quietMinutes: 7, maxRunsPerDay: 3 } } }).normal)
    .toEqual({ quietMinutes: 7, maxWaitMinutes: 45, maxRunsPerDay: 3 });
});

it("旧流程配置补齐提交检查默认值，并保持各次加载独立", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-commits-config-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ flows: {} }));
  const first = loadConfig(home), second = loadConfig(home);
  expect(first.flows.commits).toEqual({ enabled: true, quietMinutes: 30 });
  first.flows.commits.enabled = false;
  expect(second.flows.commits.enabled).toBe(true);
  await saveConfig(first, home);
  expect(loadConfig(home).flows.commits.enabled).toBe(false);
});

it("旧配置不配流程档位，各档可独立保存并合并其他进程的设置", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-tiers-"));
  const first = loadConfig(home), second = loadConfig(home);
  expect(first.agents.tiers).toEqual({});
  first.agents.tiers.cheap = { profile: "example-ai", model: "small", effort: "low" };
  expect(second.agents.tiers).toEqual({});
  // Simulate another process; this process's merge baseline stays at what it loaded.
  writeFileSync(join(home, "config.json"), JSON.stringify(first));
  second.agents.tiers.strong = { profile: "example-ai", model: "large" };
  await saveConfig(second, home);
  expect(loadConfig(home).agents.tiers).toEqual({ cheap: { profile: "example-ai", model: "small", effort: "low" }, strong: { profile: "example-ai", model: "large" } });
});

it("loads a config that still has review tiers, keeps the rest of the review settings and drops the tiers on the next save", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-old-review-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ review: {
    tiers: [{ id: "full", name: "完整", when: { field: "change.lines", op: "gte", value: 300 }, checks: ["reviewer", "review-business"], maxRounds: 3, lead: true, confirmPlan: true }],
    rereviewAllEvery: 5, checks: { "review-business": { label: "业务", blocks: "major", when: null } },
  } }));
  const config = loadConfig(home);
  expect(config.review).not.toHaveProperty("tiers");
  expect(config.review).toMatchObject({ rereviewAllEvery: 5, checks: { "review-business": { label: "业务", blocks: "major" } } });
  config.review.rereviewAllEvery = 4;
  await saveConfig(config, home);
  const onDisk = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  expect(onDisk.review).not.toHaveProperty("tiers");
  expect(onDisk.review.rereviewAllEvery).toBe(4);
});

it("a save from a process that loaded earlier keeps what another hand wrote since", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-config-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ notify: { quietStart: 23 } }));
  const service = loadConfig(home);
  // Someone else (omem setup, a CLI command, a hand edit) changes the file while the service runs.
  const edited = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  edited.notify.quietEnd = 9;
  edited.lark = { enabled: true, appId: "cli_demo" };
  writeFileSync(join(home, "config.json"), JSON.stringify(edited));
  // The service then saves one setting of its own.
  const next = structuredClone(service);
  next.notify.quietStart = 22;
  await saveConfig(next, home);
  const onDisk = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  expect(onDisk.notify).toEqual({ quietStart: 22, quietEnd: 9 });
  expect(onDisk.lark).toEqual({ enabled: true, appId: "cli_demo" });
  // The saved object is the merged config, so the caller's copy picks up the other change too.
  expect(testLarkConfig({ config: next }).appId).toBe("cli_demo");
  expect(loadConfig(home).notify.quietStart).toBe(22);
});

it("accepts a search API on localhost or the LAN and only http(s)", () => {
  const url = (value: string) => configSchema.safeParse({ embeddings: { provider: "api", url: value }, rerank: { provider: "api", api: { model: "m", url: value } } }).success;
  for (const ok of ["http://localhost:11434/v1", "http://127.0.0.1:8080/v1", "http://192.168.1.5/v1", "https://api.example.com/v1"]) expect(url(ok), ok).toBe(true);
  for (const bad of ["ftp://example.com/v1", "javascript:alert(1)", "api.example.com/v1"]) expect(url(bad), bad).toBe(false);
});

it("旧档位与任务候选留在原处，空的组读它们；保存过的组重新加载后保留", async () => {
  const home = mkdtempSync(join(tmpdir(), "omem-ai-policy-"));
  const ai = { profile: "example", model: "small", effort: "low" };
  writeFileSync(join(home, "config.json"), JSON.stringify({ agents: { tiers: { cheap: ai }, routing: { candidates: [{ ...ai, when: "短任务" }] } } }));
  const config = loadConfig(home);
  // Not copied: the settings page that still edits tiers and candidates keeps taking effect.
  expect(config.agents.groups.map(g => [g.id, g.items])).toEqual([["strong", []], ["standard", []], ["cheap", []]]);
  expect(groupItems({ config }, "cheap")).toEqual([ai]);
  expect(groupItems({ config }, "candidates")).toEqual([{ ...ai, note: "短任务" }]);
  config.agents.tiers.cheap = { profile: "edited" };
  expect(groupItems({ config }, "cheap")).toEqual([{ profile: "edited" }]);
  config.agents.groups[2].items.push({ profile: "second" });
  await saveConfig(config, home);
  expect(loadConfig(home).agents.groups).toEqual(config.agents.groups);
  expect(groupItems({ config: loadConfig(home) }, "cheap")).toEqual([{ profile: "second" }]);
  expect(config.agents.policy).toEqual({ deny: [], classes: {} });
});
