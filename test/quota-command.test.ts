import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "./helpers.ts";
import { agentProfileSchema } from "../src/core/config.ts";
import { declarePluginBackends, registerPluginBackends } from "../src/agents/catalog.ts";
import { parseCommandQuota, quotaCommandSchema, readCommandQuota } from "../src/agents/quota-command.ts";
import { quotaAvoid, quotaView, refreshQuota } from "../src/agents/quota.ts";
import { pluginBackendSchema } from "../src/plugins/backends.ts";
import { noteQueueAbandoned, outOfQuotaUntil, queueReport } from "../src/agents/capacity.ts";

const reset = "2099-01-02T00:00:00.000Z";
const fixture = { models: [{ id: "Sample-Pro", usage: { percent: 100, reset: Date.parse(reset) / 1000 } }, { id: "sample-small", usage: null }] };
const spec = quotaCommandSchema.parse({ command: process.execPath, args: ["-e", "console.log(process.env.SAMPLE_QUOTA)"],
  mapping: { items: ["models"], model: ["id"], usedPercent: ["usage", "percent"], resetsAt: ["usage", "reset"], windowMinutes: 1440 } });
const p = agentProfileSchema.parse({ id: "sample:backend", transport: "acp", command: process.execPath, model: "sample-pro", env: { SAMPLE_QUOTA: JSON.stringify(fixture) } });
let unregister: (() => void) | undefined;
afterEach(() => { unregister?.(); unregister = undefined; declarePluginBackends("sample", "示例", []); });

describe("declarative quota adapter", () => {
  it("maps provider JSON to model windows, skipping models with no reported usage", () => {
    expect(parseCommandQuota(fixture, spec)).toEqual({ windows: [{ name: "sample-pro · 1440m", usedPercent: 100, model: "sample-pro", models: ["sample-pro"], resetsAt: reset, windowMinutes: 1440 }] });
    expect(() => parseCommandQuota({}, spec)).toThrow();
    expect(() => parseCommandQuota({ models: [{ usage: fixture.models[0].usage }] }, spec)).toThrow();
    expect(() => parseCommandQuota({ models: [{ ...fixture.models[0], usage: { percent: 101 } }] }, spec)).toThrow();
    expect(parseCommandQuota({ windows: [] }, { command: "example", args: [] })).toEqual({ windows: [] });
  });

  it("reads a trusted catalog adapter, caches and displays windows, and avoids only the reported model", async () => {
    const app = testApp();
    try {
      const entry = pluginBackendSchema.parse({ id: "backend", name: "示例", command: process.execPath, quota: spec });
      const { env, ...backend } = entry;
      declarePluginBackends("sample", "示例", [{ ...backend, envNames: env }]); unregister = registerPluginBackends("sample");
      const snap = await refreshQuota(app, p, 0);
      expect(snap).toMatchObject({ via: "command", windows: [{ model: "sample-pro", usedPercent: 100, resetsAt: reset }] });
      expect(quotaView(app, p)?.windows[0]).toMatchObject({ model: "sample-pro", used: 100 });
      expect(quotaAvoid(app, p)).toContain("100%");
      expect(quotaAvoid(app, { ...p, model: "sample-small" })).toBeNull();
      expect(quotaAvoid(app, { ...p, model: "sample-pro2" })).toBeNull();
      app.config.agents.queue = [{ profile: p.id, dailyAfter: 1 }];
      noteQueueAbandoned(app, p);
      expect(outOfQuotaUntil(app, p)).toBe(reset);
      expect(queueReport(app, p)[0].message).toMatch(/今天排队太多/);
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
    const app = testApp(); app.config.timezone = "Asia/Shanghai";
    try {
      const entry = pluginBackendSchema.parse({ id: "backend", name: "示例", command: process.execPath,
        quota: { ...spec, mapping: { ...spec.mapping!, windowMinutes: 10080 } } });
      const { env, ...backend } = entry;
      declarePluginBackends("sample", "示例", [{ ...backend, envNames: env }]); unregister = registerPluginBackends("sample");
      await refreshQuota(app, p, 0);
      app.config.agents.queue = [{ profile: p.id, dailyAfter: 1 }];
      noteQueueAbandoned(app, p, Date.parse("2026-11-29T17:45:00Z"));
      expect(outOfQuotaUntil(app, p, new Date("2026-11-29T17:45:00Z"))).toBe("2026-11-30T16:00:00.000Z");
    } finally { app.db.close(); }
  });
});
