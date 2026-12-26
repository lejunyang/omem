import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { declarePluginBackends, registerPluginBackends } from "../../../../src/kernel/agent/backends/catalog.ts";
import { parseCommandQuota, quotaCommandSchema, readCommandQuota } from "../../../../src/kernel/agent/accounts/quota-command.ts";
import { loadAvoid, loadOf, loadSettings, quotaAvoid, quotaPressure, quotaView, refreshLoads, refreshQuota } from "../../../../src/kernel/agent/accounts/quota.ts";
import { policyBackends, profilesFor } from "../../../../src/kernel/agent/prompt/ai-policy.ts";
import { acpCatalog } from "../../../../src/kernel/agent/backends/catalog.ts";
import { pluginBackendSchema } from "../../../../src/kernel/modules/plugins/catalog/backends.ts";
import { acquire, downReason, markDown, noteQueueAbandoned, outOfQuotaUntil, pressureRank, queueReport, releaseRun } from "../../../../src/kernel/agent/backends/capacity.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { saveProbe } from "../../../../src/loops/improve/probe.ts";
import { chooseAI } from "../../../../src/kernel/agent/backends/choose-ai.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";

const reset = "2099-01-02T00:00:00.000Z";
const fixture = { models: [{ id: "Sample-Pro", usage: { percent: 100, reset: Date.parse(reset) / 1000 } }, { id: "sample-small", usage: null }] };
const spec = quotaCommandSchema.parse({ command: process.execPath, args: ["-e", "console.log(process.env.SAMPLE_QUOTA)"],
  mapping: { items: ["models"], model: ["id"], usedPercent: ["usage", "percent"], resetsAt: ["usage", "reset"], windowMinutes: 1440 } });
const p = agentProfileSchema.parse({ id: "sample:backend", transport: "acp", command: process.execPath, model: "sample-pro", env: { SAMPLE_QUOTA: JSON.stringify(fixture) } });
let unregister: (() => void) | undefined;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); setDecisionFetchForTests(null); unregister?.(); unregister = undefined; declarePluginBackends("sample", "示例", []); });

describe("declarative quota adapter", () => {
  it("maps load independently of usage, keeps zeroes and accepts load above 100", () => {
    const mapping = { ...spec.mapping!, loadPercent: ["load", "percent"], queueSize: ["load", "queue"], outQpm: ["load", "out"], totalQpm: ["load", "total"] };
    expect(parseCommandQuota({ models: [
      { ...fixture.models[0], load: { percent: 133, queue: 0, out: 4, total: 8 } },
      { id: "sample-small", usage: null, load: { percent: 33, queue: null } },
      { id: "unknown", usage: null, load: null },
    ] }, { ...spec, mapping })).toMatchObject({ windows: [{ usedPercent: 100 }], loads: [
      { model: "sample-pro", loadPercent: 133, queueSize: 0, outQpm: 4, totalQpm: 8 },
      { model: "sample-small", loadPercent: 33 },
    ] });
    const traex = acpCatalog.find(e => e.id === "traex")!.quota!;
    expect(typeof traex).toBe("object");
    // Its daily usage is not read, whatever the command prints.
    expect(parseCommandQuota({ models: [{ slug: "Sample-Pro", business_metadata: { load: { load_percent: 33, queue_size: null }, internal_daily_usage: { usagePercent: 100, resetTime: 4070995200 } } }] }, traex as typeof spec))
      .toEqual({ windows: [], loads: [{ model: "sample-pro", loadPercent: 33 }] });
    expect(quotaCommandSchema.parse(traex)).toEqual(traex);
    // A mapping reads usage with its reset and length, or only the load.
    const { usedPercent, ...noUsage } = spec.mapping!;
    expect(quotaCommandSchema.safeParse({ ...spec, mapping: noUsage }).success).toBe(false);
    expect(quotaCommandSchema.safeParse({ ...spec, mapping: { items: ["models"], model: ["id"], usedPercent } }).success).toBe(false);
    expect(quotaCommandSchema.safeParse({ ...spec, mapping: { items: ["models"], model: ["id"] } }).success).toBe(false);
  });

  it("refreshes once per account, expires load separately and preserves its read time on failure", async () => {
    const app = await testApp();
    try {
      const adapter = { ...spec, soft: true, mapping: { ...spec.mapping!, loadPercent: ["load", "percent"] } };
      const entry = pluginBackendSchema.parse({ id: "backend", name: "示例", command: process.execPath, quota: adapter });
      const { env, ...backend } = entry;
      declarePluginBackends("sample", "示例", [{ ...backend, envNames: env }]); unregister = registerPluginBackends("sample");
      app.config.agents.profiles.push(p);
      const profile = { ...p, env: { SAMPLE_QUOTA: JSON.stringify({ models: [{ ...fixture.models[0], load: { percent: 33 } }] }) } };
      await Promise.all([refreshLoads(app, [profile, { ...profile, model: "sample-small" }]), refreshLoads(app, [profile])]);
      const view = (await quotaView(app, profile))!;
      expect(await loadOf(app, profile)).toMatchObject({ loadPercent: 33, readAt: view.loadReadAt });
      expect((await policyBackends(app, "owner")).find(b => b.id === p.id)?.quota).toEqual(view);
      await saveProbe(app, p.id, { at: new Date().toISOString(), agent: "fake", models: [], efforts: [] });
      const listing = await callTool({ userId: "owner", app, actor: "agent", tools: new Set(["list_ai_backends"]), runId: null, spaceId: "personal", spaces: ["personal"] }, "list_ai_backends", { profile: p.id });
      expect(listing.isError, listing.text).toBe(false);
      const listed = JSON.parse(listing.text).backends.find((b: { id: string }) => b.id === p.id);
      expect(listed.quota).toMatchObject({ soft: true, loads: [{ model: "sample-pro", loadPercent: 33 }], loadReadAt: view.loadReadAt, loadStale: false });
      const at = Date.parse(view.loadReadAt!);
      expect(await loadOf(app, profile, at + 3 * 60_000)).toBeNull();
      expect(await quotaView(app, profile, at + 3 * 60_000)).toMatchObject({ windows: [{ used: 100 }], loads: [{ loadPercent: null }], loadStale: true });
      app.config.agents.capacity.quotaBySource[p.id] = { loadMaxAgeMinutes: 5, loadAvoidAbove: 120, softQuotaLoadBelow: 50 };
      expect(loadSettings(app, profile)).toEqual({ maxAgeMs: 300_000, avoidAbove: 120, softBelow: 50 });
      expect(await loadOf(app, profile, at + 3 * 60_000)).not.toBeNull();
      const invalid = { ...profile, env: { SAMPLE_QUOTA: "invalid" } };
      await refreshLoads(app, [invalid]);
      expect((await quotaView(app, profile))?.error).toBeUndefined();
      await refreshQuota(app, invalid, 0);
      expect(await quotaView(app, profile)).toMatchObject({ loadReadAt: view.loadReadAt, error: expect.any(String) });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(at + 6 * 60_000);
      await refreshLoads(app, [profile]);
      expect((await quotaView(app, profile))?.loadStale).toBe(false);
      expect((await quotaView(app, profile))?.error).toBeUndefined();
    } finally { app.db.close(); }
  });
  it("maps provider JSON to model windows, skipping models with no reported usage", () => {
    expect(parseCommandQuota(fixture, spec)).toEqual({ windows: [{ name: "sample-pro · 1440m", usedPercent: 100, model: "sample-pro", models: ["sample-pro"], resetsAt: reset, windowMinutes: 1440 }] });
    expect(() => parseCommandQuota({}, spec)).toThrow();
    expect(() => parseCommandQuota({ models: [{ usage: fixture.models[0].usage }] }, spec)).toThrow();
    expect(() => parseCommandQuota({ models: [{ ...fixture.models[0], usage: { percent: 101 } }] }, spec)).toThrow();
    expect(parseCommandQuota({ windows: [] }, { command: "example", args: [] })).toEqual({ windows: [] });
  });

  it("reads a trusted catalog adapter, caches and displays windows, and avoids only the reported model", async () => {
    const app = await testApp();
    try {
      const entry = pluginBackendSchema.parse({ id: "backend", name: "示例", command: process.execPath, quota: spec });
      const { env, ...backend } = entry;
      declarePluginBackends("sample", "示例", [{ ...backend, envNames: env }]); unregister = registerPluginBackends("sample");
      const snap = await refreshQuota(app, p, 0);
      expect(snap).toMatchObject({ via: "command", windows: [{ model: "sample-pro", usedPercent: 100, resetsAt: reset }] });
      expect((await quotaView(app, p))?.windows[0]).toMatchObject({ model: "sample-pro", used: 100 });
      expect(await quotaAvoid(app, p)).toContain("100%");
      expect(await quotaAvoid(app, { ...p, model: "sample-small" })).toBeNull();
      expect(await quotaAvoid(app, { ...p, model: "sample-pro2" })).toBeNull();
      app.config.agents.queue = [{ profile: p.id, dailyAfter: 1 }];
      await noteQueueAbandoned(app, p);
      expect(await outOfQuotaUntil(app, p)).toBe(reset);
      expect((await queueReport(app, p))[0].message).toMatch(/今天排队太多/);
      expect(await refreshQuota(app, { ...p, env: { SAMPLE_QUOTA: "invalid" } })).toEqual(snap);
      expect(await refreshQuota(app, { ...p, env: { SAMPLE_QUOTA: "invalid" } }, 0)).toMatchObject({ error: expect.any(String), windows: snap!.windows });
    } finally { app.db.close(); }
  });

  it("reports invalid output, process failure, timeout and cancellation without outputting credentials", async () => {
    await expect(readCommandQuota({ ...p, env: { SAMPLE_QUOTA: "secret" } }, spec)).rejects.toThrow("JSON");
    await expect(readCommandQuota(p, { command: process.execPath, args: ["-e", "process.exit(1)"] })).rejects.toThrow("退出");
    await expect(readCommandQuota(p, { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"] }, undefined, 100)).rejects.toThrow("没有及时回答");
    const ctrl = new AbortController(); ctrl.abort();
    await expect(readCommandQuota(p, spec, ctrl.signal)).rejects.toThrow("CANCELLED");
  });

  it("uses local midnight for queue avoidance when the known model window is weekly", async () => {
    const app = await testApp(); app.config.timezone = "Asia/Shanghai";
    try {
      const entry = pluginBackendSchema.parse({ id: "backend", name: "示例", command: process.execPath,
        quota: { ...spec, mapping: { ...spec.mapping!, windowMinutes: 10080 } } });
      const { env, ...backend } = entry;
      declarePluginBackends("sample", "示例", [{ ...backend, envNames: env }]); unregister = registerPluginBackends("sample");
      await refreshQuota(app, p, 0);
      app.config.agents.queue = [{ profile: p.id, dailyAfter: 1 }];
      await noteQueueAbandoned(app, p, Date.parse("2026-11-29T17:45:00Z"));
      expect(await outOfQuotaUntil(app, p, new Date("2026-11-29T17:45:00Z"))).toBe("2026-11-30T16:00:00.000Z");
    } finally { app.db.close(); }
  });
});

describe("soft quota and load in selection", () => {
  const loadMapping = { ...spec.mapping!, loadPercent: ["load", "percent"] };
  const withLoad = (pro: number | null, small: number | null) => ({ ...p, env: { SAMPLE_QUOTA: JSON.stringify({ models: [
    { ...fixture.models[0], load: pro === null ? null : { percent: pro } },
    { id: "sample-small", usage: null, load: small === null ? null : { percent: small } },
  ] }) } });
  const setup = async (soft: boolean) => {
    const app = await testApp();
    const entry = pluginBackendSchema.parse({ id: "backend", name: "示例", command: process.execPath, quota: { ...spec, soft, mapping: loadMapping } });
    const { env, ...backend } = entry;
    declarePluginBackends("sample", "示例", [{ ...backend, envNames: env }]); unregister = registerPluginBackends("sample");
    app.config.agents.profiles.push(p);
    return app;
  };

  it.each([false, true])("refreshes load for custom groups before describing decision candidates (use: %s)", async (use) => {
    const app = await setup(true);
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      const now = Date.now();
      vi.setSystemTime(now - 4 * 60_000);
      await refreshQuota(app, withLoad(133, 10), 0);
      vi.setSystemTime(now);
      expect((await quotaView(app, p))?.loadStale).toBe(true);
      app.config.agents.profiles[app.config.agents.profiles.findIndex(x => x.id === p.id)] = withLoad(33, 10);
      app.config.agents.groups = [
        { id: "custom-strong", name: "自定义强", spread: false, items: [{ profile: p.id }] },
        { id: "custom-standard", name: "自定义标准", spread: false, items: [{ profile: p.id, model: "sample-small" }] },
      ];
      if (use) app.config.agents.policy.classes.chat = { use: ["custom-strong", "custom-standard"], strict: false, order: "choose", deny: [], said: [] };
      app.config.ai.providers = [{ id: "decision", name: "测试决策", kind: "openai", backends: [] }];
      app.config.ai.decision.provider = "decision";
      setKey(app.home, "decision", "test-key");
      const bodies: any[] = [];
      setDecisionFetchForTests(async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ answers: [{ name: "q", type: "choice", choice: "custom-strong", probabilities: [
          { value: "custom-strong", probability: 0.8 }, { value: "custom-standard", probability: 0.2 },
        ] }] });
      });
      const current = agentProfileSchema.parse({ id: "current", transport: "acp", command: process.execPath });
      await chooseAI(app, { userId: "owner", scene: "conversation", task: "整理报告", who: "本人", current });
      expect(bodies).toHaveLength(1);
      const descriptions = bodies[0].questions[0].choices.map((c: { description: string }) => c.description).join("\n");
      expect(descriptions).toContain("负载 33%");
      expect(descriptions).toContain("负载 10%");
      expect(descriptions).not.toContain("负载未知");
      expect(await quotaView(app, p)).toMatchObject({ loadStale: false, loads: [{ loadPercent: 33 }, { loadPercent: 10 }] });
    } finally { app.db.close(); }
  });

  it("keeps a spent soft quota usable under low load and sets it aside when the load is unknown or middling", async () => {
    const app = await setup(true);
    try {
      await refreshQuota(app, withLoad(33, 10), 0);
      expect(await quotaAvoid(app, p)).toBeNull();
      expect(await quotaPressure(app, p)).toEqual({ known: true, reason: null, plan: null });
      await refreshQuota(app, withLoad(90, 10), 0);
      expect(await quotaAvoid(app, p)).toBe("额度用完·负载 90%");
      expect((await quotaPressure(app, p)).reason).toBe("额度用完·负载 90%");
      await refreshQuota(app, withLoad(null, 10), 0);
      expect(await quotaAvoid(app, p)).toBe("额度用完·负载未知");
      // A stale reading counts as unknown.
      await refreshQuota(app, withLoad(33, 10), 0);
      const at = Date.parse((await quotaView(app, p))!.loadReadAt!);
      expect(await quotaAvoid(app, p, at + 3 * 60_000)).toBe("额度用完·负载未知");
    } finally { app.db.close(); }
  });

  it("leaves a spent hard quota avoided even under low load", async () => {
    const app = await setup(false);
    try {
      await refreshQuota(app, withLoad(33, 10), 0);
      expect(await quotaAvoid(app, p)).toContain("已用 100%");
      expect((await quotaPressure(app, p)).reason).toContain("已用完");
    } finally { app.db.close(); }
  });

  it("puts a model under heavy load after an alternative, and still uses it when it is the only one", async () => {
    const app = await setup(true);
    try {
      await refreshQuota(app, withLoad(133, 10), 0);
      const small = { ...p, model: "sample-small" };
      expect(await loadAvoid(app, p)).toBe("sample-pro 负载 133%，排队可能很久");
      expect(await quotaPressure(app, p)).toMatchObject({ reason: await loadAvoid(app, p), plan: "额度用完·负载 133%" });
      const moved = await acquire(app, [p, small], { runId: "load-1" });
      expect(moved.index).toBe(1);
      releaseRun("load-1");
      const alone = await acquire(app, [p], { runId: "load-2" });
      expect(alone.index).toBe(0);
      releaseRun("load-2");
      // Group order follows the same rule: a busy model stays a last resort.
      const order = await profilesFor(app, [{ profile: p.id, model: "sample-pro" }, { profile: p.id, model: "sample-small" }], app.config.agents.profiles, undefined, "owner");
      expect(order.map(x => [x.p.model, x.available, x.rank])).toEqual([["sample-small", true, 0], ["sample-pro", true, 2]]);
      app.config.agents.capacity.quotaBySource[p.id] = { loadAvoidAbove: 150 };
      expect(await loadAvoid(app, p)).toBeNull();
    } finally { app.db.close(); }
  });

  it("shares pressure ranks across capacity and group ordering without changing hours or availability", async () => {
    const app = await setup(true);
    try {
      app.config.timezone = "UTC";
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-05T12:00:00Z"));
      const small = { ...p, model: "sample-small" };
      await refreshQuota(app, withLoad(90, 10), 0);
      expect([await pressureRank(app, small), await pressureRank(app, p)]).toEqual([0, 1]);
      await refreshQuota(app, withLoad(133, 10), 0);
      expect(await pressureRank(app, p)).toBe(2);
      markDown(app, p, "崩溃");
      expect(await pressureRank(app, p)).toBe(3);
      expect((await profilesFor(app, [{ profile: p.id }], app.config.agents.profiles, undefined, "owner"))[0].rank).toBe(3);
      const hours = "13:00-14:00";
      expect((await profilesFor(app, [{ profile: p.id, model: "sample-small", hours }], app.config.agents.profiles, undefined, "owner"))[0].rank).toBe(3);
      const missing = { ...small, id: "missing", source: "missing", command: "/nonexistent/sample-agent" };
      expect((await profilesFor(app, [{ profile: "missing" }], [missing], undefined, "owner"))[0].rank).toBe(4);
      const clean = { ...small, id: "clean", source: "clean" };
      expect((await profilesFor(app, [{ profile: "clean", hours }], [clean], undefined, "owner"))[0].rank).toBe(1);
    } finally { app.db.close(); }
  });

  it("lets only a reading newer than the queue timeout lift or extend the queue penalty", async () => {
    const app = await setup(true);
    try {
      const now = Date.now();
      await refreshQuota(app, withLoad(10, 10), 0);
      markDown(app, p, "排队超时", now + 1000, "queue");
      // The reading predates the timeout: the penalty stands.
      expect(await downReason(app, p, now + 2000)).toBe("排队超时");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(now + 5000);
      await refreshQuota(app, withLoad(10, 10), 0);
      expect(await downReason(app, p)).toBeNull();
      markDown(app, p, "排队超时", now + 6000, "queue", 60_000);
      vi.setSystemTime(now + 10_000);
      await refreshQuota(app, withLoad(120, 10), 0);
      // Still busy: kept for another full cooldown from the reading, past the original minute.
      expect(await downReason(app, p, now + 120_000)).toBe("排队超时");
      // A crash is not lifted by a low load.
      markDown(app, p, "崩溃", now + 11_000);
      vi.setSystemTime(now + 12_000);
      await refreshQuota(app, withLoad(10, 10), 0);
      expect(await downReason(app, p)).toBe("崩溃");
    } finally { app.db.close(); }
  });
});
