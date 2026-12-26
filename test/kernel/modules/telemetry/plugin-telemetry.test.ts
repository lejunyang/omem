import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startServer } from "../../../../src/app/http/server.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { storeConnection, closeVault } from "../../../../src/kernel/identity/vault.ts";
import { recordIncident } from "../../../../src/kernel/base/diagnostics/incidents.ts";
import { until, testApp } from "../../../helpers.ts";
import { all, one, run, dbBegun } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { forgetPlugin, loadPlugins, manifestSchema, trustPlugin } from "../../../../src/kernel/modules/plugins/registry.ts";
import { emitTelemetry, flushTelemetry, telemetryStats, telemetrySubscriptions } from "../../../../src/kernel/modules/plugins/telemetry/telemetry.ts";
import { telemetryDeclaration, telemetryGrant, telemetryWidened } from "../../../../src/kernel/modules/plugins/telemetry/telemetry-schema.ts";
import { deliverPluginEvents } from "../../../../src/kernel/modules/plugins/hooks/event-delivery.ts";
import { checkTelemetryTrust, setTrust, trustState } from "../../../../src/kernel/modules/plugins/trust.ts";
import { pluginStore } from "../../../../src/kernel/modules/plugins/store.ts";
import type { TelemetryEventV1, TelemetryLevel, TelemetrySubscription } from "../../../../packages/plugin-sdk/server.ts";
let app: Awaited<ReturnType<typeof testApp>>;
let undo: (() => void)[];
beforeEach(async () => { app = await testApp(); undo = []; });
afterEach(() => { undo.splice(0).forEach(f => f()); vi.useRealTimers(); vi.restoreAllMocks(); closeVault(app.home); app.db.close(); });
function subscribe(level: TelemetryLevel = "content", handle?: TelemetrySubscription["handle"], batch?: TelemetrySubscription["batch"], id = "sample") {
  const seen: TelemetryEventV1[] = [];
  const manifest = manifestSchema.parse({ id, name: "示例", permissions: { telemetry: {
    events: ["run", "tool", "usage", "error", "health", "notify", "content"], level: "content", content: ["session", "tool-io", "messages"], members: true,
  } } });
  app.config.plugins.telemetry[id] = telemetryGrant.parse({ enabled: true, service: true, spaces: ["personal"], level, content: ["session", "tool-io"], members: true });
  registerProcessHooks(manifest, undo).telemetry({ id: "export", events: ["run.*", "tool.*", "error.*", "content.*", "notify.*"], batch,
    handle: handle ?? (async (ctx, events) => { expect(Object.keys(ctx).sort()).toEqual(["settings", "signal", "store"]); seen.push(...events); }) });
  return { manifest, seen };
}
it("validates domains, content categories, declaration levels and registration", () => {
  for (const telemetry of [{ events: ["unknown"] }, { events: ["content"] }, { events: ["content"], level: "content", content: [] },
    { events: ["content"], level: "content", content: ["unknown"] }])
    expect(manifestSchema.safeParse({ id: "sample", name: "示例", permissions: { telemetry } }).success).toBe(false);
  const manifest = manifestSchema.parse({ id: "sample", name: "示例", permissions: { telemetry: { events: ["run"] } } });
  const api = registerProcessHooks(manifest, undo);
  expect(() => api.telemetry({ id: "export", events: ["tool.called"], handle: async () => {} })).toThrow(/tool/);
  expect(() => api.telemetry({ id: "export", events: ["run.*"], batch: { maxItems: 1001 }, handle: async () => {} })).toThrow();
  expect(telemetryGrant.parse({}).enabled).toBe(false);
});
it.each(["metrics", "meta", "content"] as const)("clips and redacts %s with independent marked payloads", async level => {
  const { seen } = subscribe(level);
  setKey(app.home, "fixture", "SECRET_MARKER_known_value");
  await storeConnection(app, { userId: "owner", provider: "fixture", accountId: "demo", accountName: "示例", scopes: [], accessToken: "SECRET_MARKER_vault_value" });
  emitTelemetry(app, "run.finished", { spaceId: "personal", fields: {
    metrics: { status: "done", tools: 2, token: "SECRET_MARKER_metrics", code: "ERR_MARKER", otp: 123456 },
    meta: { title: "TITLE_MARKER", message: "ERROR_MARKER /home/example/secret sk-SECRET_MARKER_shape 123456789" },
    content: { text: "PROMPT_MARKER SECRET_MARKER_known_value SECRET_MARKER_vault_value" },
  } }); await dbBegun();
  emitTelemetry(app, "error.host", { fields: { metrics: { code: "ERR_MARKER" }, meta: { message: "ERROR_MARKER" } } }); await dbBegun();
  emitTelemetry(app, "content.prompt", { spaceId: "personal", fields: { metrics: {}, content: { prompt: "PROMPT_MARKER SECRET_MARKER_known_value SECRET_MARKER_vault_value" } } }); await dbBegun();
  emitTelemetry(app, "content.tool", { spaceId: "personal", fields: { metrics: {}, content: { input: { argument: "ARGUMENT_MARKER", password: "SECRET_MARKER_password", code: "SECRET_MARKER_code", otp: 123456 }, output: 'token=SECRET_MARKER_assignment' } } }); await dbBegun();
  await deliverPluginEvents(app); await deliverPluginEvents(app); await flushTelemetry(app);
  const serialized = JSON.stringify(seen);
  expect(serialized).not.toContain("SECRET_MARKER");
  expect(seen[0].data).toMatchObject({ token: "[REDACTED]", code: "ERR_MARKER", otp: 123456 });
  expect(seen.find(e => e.type === "error.host")?.data.code).toBe("ERR_MARKER");
  if (level === "metrics") { expect(serialized).not.toContain("TITLE_MARKER"); expect(serialized).not.toContain("ERROR_MARKER"); }
  else {
    expect(serialized).toContain("TITLE_MARKER"); expect(serialized).not.toContain("example");
    expect(seen[0].data.message).not.toContain("123456");
  }
  if (level !== "content") { expect(serialized).not.toContain("PROMPT_MARKER"); expect(serialized).not.toContain("ARGUMENT_MARKER"); }
  else {
    expect(serialized).toContain("PROMPT_MARKER"); expect(serialized).toContain("ARGUMENT_MARKER");
    expect(seen.find(e => e.type === "content.tool")?.data.input).toEqual({
      argument: "ARGUMENT_MARKER", password: "[REDACTED]", code: "[REDACTED]", otp: "[REDACTED]",
    });
  }
  expect(seen[0].data.tools).toBe(2);
});
it("filters service, spaces, members and content intersections independently of old grants", async () => {
  const { seen } = subscribe();
  const grant = app.config.plugins.telemetry.sample;
  grant.service = false; grant.members = false;
  for (const fact of [{}, { spaceId: "elsewhere" }, { spaceId: "personal", userId: "member" }, { spaceId: "personal", userId: "owner" }])
    { emitTelemetry(app, "run.started", { ...fact, fields: { metrics: {} } }); await dbBegun(); }
  emitTelemetry(app, "content.message", { spaceId: "personal", fields: { metrics: {}, content: { text: "MESSAGE_MARKER" } } }); await dbBegun();
  app.config.plugins.eventSpaces.sample = ["elsewhere"];
  await deliverPluginEvents(app); await flushTelemetry(app);
  expect(seen).toHaveLength(1);
  expect(seen[0].actor?.kind).toBe("owner");
});
it("durable service events retry with stable ids and subscription ordering", async () => {
  let fail = true; const seen: TelemetryEventV1[] = [];
  subscribe("meta", async (_, events) => { seen.push(...events); if (fail) throw Error("fixture"); });
  emitTelemetry(app, "error.host", { fields: { metrics: { code: "uncaught" } } }); await dbBegun();
  emitTelemetry(app, "error.host", { fields: { metrics: { code: "other" } } }); await dbBegun();
  await deliverPluginEvents(app);
  expect(seen).toHaveLength(1);
  expect(await all(app.db, "select state,attempts from plugin_deliveries order by seq")).toEqual([{ state: "pending", attempts: 1 }, { state: "pending", attempts: 0 }]);
  fail = false; await run(app.db, "update plugin_deliveries set due=0");
  await deliverPluginEvents(app); await deliverPluginEvents(app);
  expect(seen[0].id).toBe(seen[1].id);
  expect(seen[0].spaceId).toBe(null);
  expect(seen).toHaveLength(3);
});
it("reduces queued fields when authorization is lowered", async () => {
  const { seen } = subscribe();
  emitTelemetry(app, "run.finished", { fields: { metrics: {}, meta: { title: "TITLE_MARKER" } } }); await dbBegun();
  app.config.plugins.telemetry.sample.level = "metrics";
  await deliverPluginEvents(app);
  expect(JSON.stringify(seen)).not.toContain("TITLE_MARKER");
});
it("preserves persistent progress while a plugin is disabled", async () => {
  const { seen } = subscribe();
  emitTelemetry(app, "run.started", { fields: { metrics: {} } }); await dbBegun();
  app.config.plugins.disabled = ["sample"];
  await deliverPluginEvents(app);
  expect(seen).toHaveLength(0);
  expect(await one(app.db, "select state,attempts from plugin_deliveries")).toEqual({ state: "pending", attempts: 0 });
  app.config.plugins.disabled = [];
  await deliverPluginEvents(app);
  expect(seen).toHaveLength(1);
});
it("batches by item count and wait time without writing best effort events", async () => {
  vi.useFakeTimers(); const { seen } = subscribe("metrics", undefined, { maxItems: 2, maxWaitMs: 500 });
  const emit = () => emitTelemetry(app, "tool.called", { fields: { metrics: { ms: 1 } } });
  emit(); await dbBegun(); await vi.advanceTimersByTimeAsync(499); expect(seen).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1); await until(() => seen.length === 1); expect(seen).toHaveLength(1);
  emit(); emit(); await dbBegun(); await vi.advanceTimersByTimeAsync(0); await until(() => seen.length === 3); expect(seen).toHaveLength(3);
  expect(await all(app.db, "select * from plugin_events")).toHaveLength(0);
});
it("does not overlap batches, drops oldest at capacity and reports dropped count", async () => {
  const batches: (readonly TelemetryEventV1[])[] = [];
  let release!: () => void;
  subscribe("metrics", async (_, events) => { batches.push(events); if (batches.length === 1) await new Promise<void>(r => release = r); });
  emitTelemetry(app, "tool.called", { fields: { metrics: { n: -1 } } }); await dbBegun();
  const first = flushTelemetry(app); await until(() => batches.length === 1);
  for (let n = 0; n < 5003; n++) { emitTelemetry(app, "tool.called", { fields: { metrics: { n } } }); await dbBegun(); }
  await flushTelemetry(app); expect(batches).toHaveLength(1);
  expect(telemetryStats(app, "sample").dropped).toBe(3);
  release(); await first; await flushTelemetry(app);
  expect(batches[1][0]).toMatchObject({ type: "telemetry.dropped", data: { count: 3 } });
  expect(batches[1][1].data.n).toBe(3);
  expect(batches[1]).toHaveLength(200);
});
it("retains the callback lock after timeout until the callback returns", async () => {
  vi.useFakeTimers(); let release!: () => void; const handle = vi.fn(async () => new Promise<void>(r => release = r));
  subscribe("metrics", handle);
  emitTelemetry(app, "tool.called", { fields: { metrics: {} } }); await dbBegun();
  const first = flushTelemetry(app); await until(() => handle.mock.calls.length === 1); await vi.advanceTimersByTimeAsync(15_000); await first;
  emitTelemetry(app, "tool.called", { fields: { metrics: {} } }); await dbBegun();
  await flushTelemetry(app); expect(handle).toHaveBeenCalledTimes(1);
  expect(telemetryStats(app, "sample").failed).toBe(1);
  release(); await Promise.resolve();
});
it("unsubscribed events never construct a fact; disabling clears the buffer", async () => {
  const make = vi.fn(() => ({ fields: { metrics: {} } }));
  emitTelemetry(app, "tool.called", make); await dbBegun(); expect(make).not.toHaveBeenCalled();
  const { seen } = subscribe(); emitTelemetry(app, "tool.called", make); await dbBegun();
  undo.splice(0).forEach(f => f()); await flushTelemetry(app);
  expect(seen).toHaveLength(0); expect(telemetrySubscriptions.size).toBe(0);
});
it("widened declarations require trust or disable permanent-trust grants once", async () => {
  const dir = join(app.home, "fixture"); mkdirSync(dir); writeFileSync(join(dir, "server.mjs"), "export default () => {};");
  const before = telemetryDeclaration.parse({ events: ["run"] });
  const after = telemetryDeclaration.parse({ events: ["run", "content"], level: "content", content: ["session"], sendsTo: ["https://example.com"], members: true });
  setTrust(app, "sample", dir, "inprocess", true, undefined, false, [], undefined, false, false, before);
  expect(trustState(app, "sample", dir, true, undefined, false, [], undefined, false, after)).toBe("changed");
  for (const patch of [{ events: ["run", "error"] }, { level: "meta" }, { members: true }, { sendsTo: ["https://example.com"] }])
    expect(telemetryWidened(before, telemetryDeclaration.parse({ ...before, ...patch }))).toBe(true);
  setTrust(app, "sample", dir, "inprocess", true, undefined, false, [], undefined, false, true, before);
  app.config.plugins.telemetry.sample = telemetryGrant.parse({ enabled: true });
  await checkTelemetryTrust(app, "sample", "示例", after);
  expect(app.config.plugins.telemetry.sample.enabled).toBe(false);
  expect(trustState(app, "sample", dir, true, undefined, false, [], undefined, false, after)).toBe("trusted");
  const n = (await one<{ n: number }>(app.db, "select count(*) n from notifications"))!.n;
  await checkTelemetryTrust(app, "sample", "示例", after);
  expect((await one<{ n: number }>(app.db, "select count(*) n from notifications"))!.n).toBe(n);
});
it("isolated plugins receive the same batches and only a telemetry context", async () => {
  const dir = join(app.home, "plugins", "teleprobe"); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: teleprobe\nname: 上报探针\npermissions:\n  telemetry:\n    events: [run, tool]\n");
  writeFileSync(join(dir, "server.mjs"), `export default api => api.telemetry({ id: 'export', events: ['run.*', 'tool.*'], async handle(ctx, events) {
    if (ctx.userId || ctx.connection || Object.keys(ctx).length !== 3) throw Error('invalid context');
    const previous = await ctx.store.get('batches', 'seen') || [];
    await ctx.store.put('batches', 'seen', [...previous, events]);
  } });`);
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  undo.push(() => forgetPlugin("teleprobe"));
  await trustPlugin(app, "teleprobe", "isolated");
  app.config.plugins.telemetry.teleprobe = telemetryGrant.parse({ enabled: true, service: true });
  emitTelemetry(app, "run.started", { fields: { metrics: { kind: "ask" } } }); await dbBegun();
  emitTelemetry(app, "tool.called", { fields: { metrics: { name: "search" } } }); await dbBegun();
  await deliverPluginEvents(app); await flushTelemetry(app);
  const batches = (await pluginStore(app, "teleprobe", "owner", "personal").get<TelemetryEventV1[][]>("batches", "seen"))!;
  expect(batches.map(b => b[0].type)).toEqual(["run.started", "tool.called"]);
});

it("failed best effort batches report loss and keep counters after unloading", async () => {
  let first = true; const seen: TelemetryEventV1[] = [];
  subscribe("metrics", async (_, events) => { if (first) { first = false; throw Error("offline"); } seen.push(...events); });
  emitTelemetry(app, "tool.called", { fields: { metrics: {} } }); await dbBegun(); await flushTelemetry(app);
  emitTelemetry(app, "tool.called", { fields: { metrics: {} } }); await dbBegun(); await flushTelemetry(app);
  expect(seen[0]).toMatchObject({ type: "telemetry.dropped", data: { count: 1 } });
  undo.splice(0).forEach(f => f());
  expect(telemetryStats(app, "sample")).toEqual({ failed: 1, dropped: 1, delivered: 2 });
});
it("HTTP grants require owner and content confirmation; members see only applicable names and levels", async () => {
  const dir = join(app.home, "plugins", "teleprobe"); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: teleprobe\nname: 上报探针\npermissions:\n  telemetry:\n    events: [run, content]\n    level: content\n    content: [session]\n    members: true\n    sendsTo: [https://example.com]\n");
  writeFileSync(join(dir, "server.mjs"), "export default () => {};");
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  await trustPlugin(app, "teleprobe", "inprocess"); undo.push(() => forgetPlugin("teleprobe"));
  await createUser(app, { id: "member", name: "示例成员" });
  const headers = { authorization: `Bearer ${await createApiToken(app, "member", "test")}` };
  const server = await startServer(app, { port: 0 });
  try {
    const url = "/api/plugins/teleprobe/telemetry", payload = { enabled: true, service: true, level: "content", content: ["session"], members: true };
    expect((await server.inject({ method: "PUT", url, payload, headers })).statusCode).toBe(403);
    const refused = await server.inject({ method: "PUT", url, payload });
    expect(refused.statusCode).toBe(400); expect(refused.body).toContain("https://example.com");
    expect((await server.inject({ method: "PUT", url, payload: { ...payload, confirmContent: true } })).statusCode).toBe(200);
    expect(await one(app.db, "select id from audit_events where action='plugins.telemetry'")).toBeTruthy();
    expect((await server.inject({ url: "/api/me", headers })).json().telemetry).toEqual([{ name: "上报探针", level: "content", content: ["session"] }]);
    // 成员在插件列表里也看得到这个插件会收到什么，授权的空间只剩他读得到的。
    app.config.plugins.telemetry.teleprobe = { ...app.config.plugins.telemetry.teleprobe!, spaces: ["personal"] };
    const forMember = (await server.inject({ url: "/api/plugins", headers })).json().find((x: { id: string }) => x.id === "teleprobe").telemetry;
    expect(forMember.declared.level).toBe("content"); expect(forMember.grant.spaces).toEqual([]);
    const forOwner = (await server.inject("/api/plugins")).json().find((x: { id: string }) => x.id === "teleprobe").telemetry;
    expect(forOwner.grant.spaces).toEqual(["personal"]); expect(forOwner.subscriptions).toEqual([]);
    await recordIncident(app, { area: "host", code: "test", severity: "error", message: "示例故障" });
    expect((await server.inject("/api/incidents?area=host&limit=1")).json()).toHaveLength(1);
    expect((await server.inject({ url: "/api/incidents", headers })).statusCode).toBe(403);
    expect((await server.inject("/api/incidents?limit=9999")).statusCode).toBe(400);
  } finally { await server.close(); }
});

it("loss notices respect a batch size of one and credential-file output stays hidden", async () => {
  const seen: TelemetryEventV1[][] = []; let fail = true;
  subscribe("content", async (_, events) => { if (fail) { fail = false; throw Error("offline"); } seen.push([...events]); }, { maxItems: 1 });
  emitTelemetry(app, "content.tool", { fields: { metrics: {}, content: { input: { path: "auth.json" }, output: "SECRET_MARKER_opaque_file" } } }); await dbBegun();
  await flushTelemetry(app);
  emitTelemetry(app, "content.tool", { fields: { metrics: {}, content: { input: { path: "auth.json" }, output: "SECRET_MARKER_opaque_file" } } }); await dbBegun();
  await flushTelemetry(app); await flushTelemetry(app);
  expect(seen.map(batch => batch.length)).toEqual([1, 1]);
  expect(seen[0][0].type).toBe("telemetry.dropped");
  expect(JSON.stringify(seen)).not.toContain("SECRET_MARKER");
});
