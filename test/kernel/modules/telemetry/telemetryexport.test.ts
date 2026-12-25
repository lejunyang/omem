import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { getPlugin, loadPlugins, setPluginEnabled } from "../../../../src/kernel/modules/plugins/registry.ts";
import { callTelemetry, emitTelemetry, flushTelemetry, telemetrySubscriptions } from "../../../../src/kernel/modules/plugins/telemetry/telemetry.ts";
import { telemetryGrant } from "../../../../src/kernel/modules/plugins/telemetry/telemetry-schema.ts";
import { deliverPluginEvents } from "../../../../src/kernel/modules/plugins/hooks/event-delivery.ts";
import { all, run, dbBegun } from "../../../../src/core/db.ts";
import type { TelemetryEventV1 } from "../../../../packages/plugin-sdk/telemetry.ts";

const id = "telemetryexport";
let app: Awaited<ReturnType<typeof testApp>>;
let dir: string;
beforeEach(async () => {
  app = await testApp(); dir = join(app.home, "plugin-data", id);
  await loadPlugins(app, undefined, m => m.id === id);
  await setPluginEnabled(app, id, true);
});
afterEach(async () => { await setPluginEnabled(app, id, false); await app.events.emit("close"); vi.restoreAllMocks(); app.db.close(); });
function grant() { app.config.plugins.telemetry[id] = telemetryGrant.parse({ enabled: true, service: true, spaces: ["personal"], level: "meta" }); }
async function settings(patch: Record<string, unknown>) { await getPlugin(id).env.saveSettings!(app, "owner", patch); }
const entry = () => telemetrySubscriptions.get(`${id}:telemetry:export`)!;
function event(n: number, type: TelemetryEventV1["type"] = "error.host", data: Record<string, unknown> = {}): TelemetryEventV1 {
  return { v: 1, id: `fixture-${n}`, type, at: new Date().toISOString(), level: "meta", node: "demo", spaceId: null, data };
}
function lines() { return readdirSync(dir).filter(f => f.endsWith(".jsonl")).sort().flatMap(f => readFileSync(join(dir, f), "utf8").trim().split("\n").map(line => JSON.parse(line))); }
async function collector(status = 200) {
  const requests: { url: string; body: string; headers: import("node:http").IncomingHttpHeaders }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({ url: req.url!, body: Buffer.concat(chunks).toString(), headers: req.headers });
    res.writeHead(status); res.end("ok");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as import("node:net").AddressInfo;
  return { requests, url: `http://127.0.0.1:${address.port}`, close: () => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())) };
}
it("loads enabled by default with meta-only declarations but does nothing while its grant is closed", async () => {
  expect(getPlugin(id)).toMatchObject({ enabled: true, source: "builtin", manifest: { name: "运行数据上报", permissions: { telemetry: { level: "meta", members: false, content: [], sendsTo: ["setting:url"] } } } });
  const fetchSpy = vi.spyOn(globalThis, "fetch"), timer = vi.spyOn(globalThis, "setTimeout");
  emitTelemetry(app, "error.host", { fields: { metrics: { code: "fixture" } } }); await dbBegun();
  emitTelemetry(app, "tool.called", { fields: { metrics: { ms: 1 } } }); await dbBegun();
  await deliverPluginEvents(app); await flushTelemetry(app);
  expect(existsSync(dir)).toBe(false); expect(fetchSpy).not.toHaveBeenCalled(); expect(timer).not.toHaveBeenCalled();
  expect(await all(app.db, "select id from plugin_events")).toHaveLength(0);
});
it("writes authorized durable and best-effort batches as JSON Lines, without members or content", async () => {
  grant();
  emitTelemetry(app, "error.host", { fields: { metrics: { code: "fixture" }, meta: { message: "示例错误" } } }); await dbBegun();
  emitTelemetry(app, "tool.called", { fields: { metrics: { ms: 2 } } }); await dbBegun();
  emitTelemetry(app, "tool.called", { spaceId: "personal", userId: "member", fields: { metrics: { ms: 3 } } }); await dbBegun();
  emitTelemetry(app, "content.text", { spaceId: "personal", fields: { metrics: {}, content: { text: "示例正文" } } }); await dbBegun();
  await deliverPluginEvents(app); await flushTelemetry(app);
  expect(lines()).toHaveLength(2);
  expect(lines().map(e => e.type).sort()).toEqual(["error.host", "tool.called"]);
  expect(lines().every(e => e.level === "meta")).toBe(true);
  expect(readdirSync(dir)).toEqual([new Date().toISOString().slice(0, 10) + ".jsonl"]);
});
it("rotates by byte size, appends to the latest existing sequence, and cleans old daily files hourly", async () => {
  grant(); await settings({ maxFileMb: 0.001, keepDays: 7 });
  mkdirSync(dir, { recursive: true });
  const today = new Date().toISOString().slice(0, 10);
  const past = (days: number) => new Date(Date.parse(today) - days * 86400_000).toISOString().slice(0, 10);
  writeFileSync(join(dir, today + "-2.jsonl"), JSON.stringify(event(0)) + "\n");
  writeFileSync(join(dir, past(8) + ".jsonl"), "old\n");
  writeFileSync(join(dir, past(7) + ".jsonl"), JSON.stringify(event(-1)) + "\n");
  writeFileSync(join(dir, "keep.txt"), "keep");
  await callTelemetry(app, entry(), [event(1, "error.host", { message: "例".repeat(180) }), event(2, "error.host", { message: "例".repeat(180) })]);
  expect(existsSync(join(dir, past(8) + ".jsonl"))).toBe(false);
  expect(existsSync(join(dir, past(7) + ".jsonl"))).toBe(true);
  expect(readdirSync(dir)).toContain(today + "-3.jsonl");
  const contents = lines(); expect(contents.map(e => e.id)).toEqual(expect.arrayContaining(["fixture-0", "fixture-1", "fixture-2"]));
  writeFileSync(join(dir, past(9) + ".jsonl"), "old\n");
  await callTelemetry(app, entry(), [event(3)]);
  expect(existsSync(join(dir, past(9) + ".jsonl"))).toBe(true);
  const dateNow = Date.now(); vi.spyOn(Date, "now").mockReturnValue(dateNow + 3600_001);
  await callTelemetry(app, entry(), [event(4)]);
  expect(existsSync(join(dir, past(9) + ".jsonl"))).toBe(false);
  expect(existsSync(join(dir, "keep.txt"))).toBe(true);
});
it("posts JSONL through host fetch with authentication and a ten-second deadline", async () => {
  const http = await collector();
  try {
    grant(); await settings({ url: http.url + "/events", authHeader: "X-Export-Key", authValue: "fixture-auth" });
    const deadline = vi.spyOn(AbortSignal, "timeout");
    const batch = [event(1), event(2)];
    await callTelemetry(app, entry(), batch);
    expect(http.requests).toHaveLength(1);
    expect(http.requests[0]).toMatchObject({ url: "/events", body: batch.map(e => JSON.stringify(e) + "\n").join(""), headers: { "x-export-key": "fixture-auth", "content-type": "application/x-ndjson" } });
    expect(deadline).toHaveBeenCalledWith(10_000); expect(lines()).toEqual(batch);
  } finally { await http.close(); }
});
it("posts OTLP traces, logs and metrics under the configured base path with the default auth header", async () => {
  const http = await collector();
  try {
    grant(); await settings({ url: http.url + "/collector/?project=demo", format: "otlp", authValue: "fixture-auth" });
    const batch = [
      { ...event(1, "run.finished", { durationMs: 25, status: "done" }), trace: { traceId: "root", spanId: "span" } },
      event(2, "error.host", { message: "示例错误", severity: "error" }), event(3, "usage.recorded", { contextUsed: 123 }),
    ];
    await callTelemetry(app, entry(), batch);
    expect(http.requests.map(r => r.url).sort()).toEqual(["/collector/v1/logs?project=demo", "/collector/v1/metrics?project=demo", "/collector/v1/traces?project=demo"]);
    for (const request of http.requests) expect(request.headers).toMatchObject({ authorization: "fixture-auth", "content-type": "application/json" });
    expect(JSON.parse(http.requests.find(r => r.url.includes("/traces"))!.body).resourceSpans[0].scopeSpans[0].spans[0]).toMatchObject({ name: "run", endTimeUnixNano: expect.any(String) });
    expect(JSON.parse(http.requests.find(r => r.url.includes("/logs"))!.body).resourceLogs[0].scopeLogs[0].logRecords[0].body).toBeDefined();
    expect(JSON.parse(http.requests.find(r => r.url.includes("/metrics"))!.body).resourceMetrics[0].scopeMetrics[0].metrics[0].gauge.dataPoints[0].asDouble).toBe(123);
    expect(lines()).toEqual(batch);
  } finally { await http.close(); }
});
it.each(["jsonl", "otlp"])("throws on %s HTTP failure and does not append a retried batch twice", async format => {
  const http = await collector(503);
  try {
    grant(); await settings({ url: http.url, format });
    const batch = [event(1)];
    await expect(callTelemetry(app, entry(), batch)).rejects.toThrow(/HTTP 503/);
    await expect(callTelemetry(app, entry(), batch)).rejects.toThrow(/HTTP 503/);
    expect(lines()).toEqual(batch); expect(http.requests).toHaveLength(2);
  } finally { await http.close(); }
});
it("lets the host retry durable failures with the same id and keeps one local copy", async () => {
  const http = await collector(503);
  try {
    await settings({ url: http.url }); grant();
    emitTelemetry(app, "error.host", { fields: { metrics: { code: "fixture" } } }); await dbBegun();
    await deliverPluginEvents(app);
    await run(app.db, "update plugin_deliveries set due = 0 where state = 'pending'");
    await deliverPluginEvents(app);
    expect(http.requests).toHaveLength(2);
    expect(lines()).toHaveLength(1); expect(JSON.parse(http.requests[0].body).id).toBe(lines()[0].id);
  } finally { await http.close(); }
});
it("rejects non-HTTP addresses before writing or sending", async () => {
  grant(); await settings({ url: "file:///example.jsonl" });
  await expect(callTelemetry(app, entry(), [event(1)])).rejects.toThrow(/http 或 https/);
  expect(existsSync(dir)).toBe(false);
});
