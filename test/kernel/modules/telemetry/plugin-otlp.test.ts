import { expect, it } from "vitest";
import { z } from "zod";
import { toOtlp, OTLP_ATTRIBUTES, type OtlpEvent, type OtlpAnyValue } from "../../../../packages/plugin-sdk/server.ts";

const at = "2026-12-05T00:00:01.123Z";
function event(type: string, data: Record<string, unknown> = {}, patch: Partial<OtlpEvent> = {}): OtlpEvent {
  return { v: 1, id: `event-${type}`, type, at, level: "meta", node: "demo", spaceId: "project-a", data, ...patch };
}
const runTrace = { traceId: "root-run", spanId: "child-run", parentId: "root-run" };
const traces = (events: OtlpEvent[]) => toOtlp(events).traces!.resourceSpans[0].scopeSpans[0].spans;
const logs = (events: OtlpEvent[]) => toOtlp(events).logs!.resourceLogs[0].scopeLogs[0].logRecords;
const metrics = (events: OtlpEvent[]) => toOtlp(events).metrics!.resourceMetrics[0].scopeMetrics[0].metrics;

// A small protocol schema independent of the mapper, including protobuf JSON's oneof fields.
const value: z.ZodType<OtlpAnyValue> = z.lazy(() => z.union([
  z.object({ stringValue: z.string() }).strict(), z.object({ boolValue: z.boolean() }).strict(),
  z.object({ doubleValue: z.number().finite() }).strict(),
  z.object({ arrayValue: z.object({ values: z.array(value) }).strict() }).strict(),
  z.object({ kvlistValue: z.object({ values: z.array(attribute) }).strict() }).strict(),
]));
const attribute = z.object({ key: z.string(), value }).strict();
const nano = z.string().regex(/^\d+$/);
const traceId = z.string().regex(/^[\da-f]{32}$/).refine(v => /[1-9a-f]/.test(v));
const spanId = z.string().regex(/^[\da-f]{16}$/).refine(v => /[1-9a-f]/.test(v));
const resource = z.object({ attributes: z.array(attribute) }).strict();
const scope = z.object({ name: z.string() }).strict();
const span = z.object({ traceId, spanId, parentSpanId: spanId.optional(), name: z.string(), kind: z.number().int().min(1).max(5),
  startTimeUnixNano: nano, endTimeUnixNano: nano, attributes: z.array(attribute), status: z.object({ code: z.number().int().min(0).max(2) }).strict() }).strict();
const log = z.object({ traceId: traceId.optional(), spanId: spanId.optional(), timeUnixNano: nano,
  severityNumber: z.number().int().min(1).max(24), severityText: z.string(), body: value, attributes: z.array(attribute) }).strict();
const dataPoint = z.object({ timeUnixNano: nano, startTimeUnixNano: nano.optional(), asDouble: z.number().finite(), attributes: z.array(attribute) }).strict();
const metric = z.union([
  z.object({ name: z.string(), unit: z.string().optional(), gauge: z.object({ dataPoints: z.array(dataPoint) }).strict() }).strict(),
  z.object({ name: z.string(), unit: z.string().optional(), sum: z.object({ dataPoints: z.array(dataPoint),
    aggregationTemporality: z.literal(1), isMonotonic: z.boolean() }).strict() }).strict(),
]);
const batchSchema = z.object({
  traces: z.object({ resourceSpans: z.array(z.object({ resource, scopeSpans: z.array(z.object({ scope, spans: z.array(span) }).strict()) }).strict()) }).strict().optional(),
  logs: z.object({ resourceLogs: z.array(z.object({ resource, scopeLogs: z.array(z.object({ scope, logRecords: z.array(log) }).strict()) }).strict()) }).strict().optional(),
  metrics: z.object({ resourceMetrics: z.array(z.object({ resource, scopeMetrics: z.array(z.object({ scope, metrics: z.array(metric) }).strict()) }).strict()) }).strict().optional(),
}).strict();

it("emits only finished runs and links child runs and tools with stable hex ids", () => {
  const started = event("run.started", {}, { trace: runTrace });
  const root = event("run.finished", { kind: "chat", durationMs: 500, status: "done" }, { trace: { traceId: "root-run", spanId: "root-run" } });
  const child = event("run.finished", { kind: "review", durationMs: 200, status: "done" }, { trace: runTrace });
  const tool = event("tool.called", { name: "search", ms: 10, success: true }, { trace: { ...runTrace, spanId: "tool-call", parentId: "child-run" } });
  expect(toOtlp([started])).toEqual({});
  const [r, c, t] = traces([started, root, child, tool]);
  expect(c.traceId).toBe(r.traceId); expect(c.parentSpanId).toBe(r.spanId);
  expect(t.traceId).toBe(r.traceId); expect(t.parentSpanId).toBe(c.spanId);
  expect(r).not.toHaveProperty("parentSpanId");
  expect(r.traceId).toMatch(/^[\da-f]{32}$/); expect(r.spanId).toMatch(/^[\da-f]{16}$/);
  expect(t.spanId).not.toBe(c.spanId);
  expect(traces([tool, child, root]).reverse()).toEqual([r, c, t]);
  expect(traces([child])[0]).toEqual(c); // No retained started-event state, even across batches.
  expect(BigInt(c.endTimeUnixNano) - BigInt(c.startTimeUnixNano)).toBe(200_000_000n);
  expect(c.endTimeUnixNano).toBe((BigInt(Date.parse(at)) * 1_000_000n).toString());
  expect(traces([event("run.finished", { startedAt: "2026-12-05T00:00:00Z", durationMs: 999 }, { trace: runTrace })])[0].startTimeUnixNano)
    .toBe("1796428800000000000");
});
it("marks failed runs and tools as OTLP errors and keeps events without trace as logs", () => {
  const [run, tool] = traces([event("run.finished", { status: "failed", durationMs: 1 }, { trace: runTrace }),
    event("tool.called", { success: false, ms: 0 }, { trace: runTrace })]);
  expect(run.status.code).toBe(2); expect(tool.status.code).toBe(2);
  const record = logs([event("tool.called", { name: "read" })])[0];
  expect(record).not.toHaveProperty("traceId"); expect(record).not.toHaveProperty("spanId");
});
it.each([["info", 9], ["warn", 13], ["error", 17], ["fatal", 21]])("maps explicit error severity %s", (severity, number) => {
  expect(logs([event("error.host", { severity, message: "服务故障" })])[0]).toMatchObject({ severityNumber: number, severityText: severity.toUpperCase(), body: { stringValue: "服务故障" } });
});
it.each([
  ["error.backend", 17], ["health.alert.opened", 13], ["health.alert.closed", 9], ["audit.recorded", 9],
  ["ask.opened", 9], ["ask.answered", 9], ["notify.sent", 9], ["run.failover", 13], ["run.queued", 9], ["telemetry.dropped", 13],
  ["future.event", 9],
])("exports %s as a log with a type-derived severity", (type, number) => {
  const result = toOtlp([event(type, { count: 2 })]);
  expect(Object.keys(result)).toEqual(["logs"]);
  expect(logs([event(type)])[0].severityNumber).toBe(number);
});
it("puts all content bodies in AnyValue and links logs to the same run span", () => {
  const events = [event("content.prompt", { texts: { system: "规则", message: "问题" } }),
    event("content.text", { text: "回答" }, { trace: runTrace }), event("content.thought", { text: "思考" }),
    event("content.message", { text: "消息" }), event("content.tool", { input: { ids: [1, true, "a"] }, output: "结果" })];
  const records = logs(events);
  expect(records[0].body).toEqual({ kvlistValue: { values: [
    { key: "system", value: { stringValue: "规则" } }, { key: "message", value: { stringValue: "问题" } },
  ] } });
  expect(records.slice(1, 4).map(r => r.body)).toEqual(["回答", "思考", "消息"].map(stringValue => ({ stringValue })));
  expect(records[1].spanId).toBe(traces([event("run.finished", { durationMs: 1 }, { trace: runTrace })])[0].spanId);
  expect(batchSchema.safeParse(toOtlp(events)).success).toBe(true);
});
it("exports actual usage snapshots as gauges and health totals as delta sums", () => {
  const events = [event("usage.recorded", { kind: "chat", backend: "demo", contextUsed: 123, contextSize: 1000 }),
    event("health.sample", { from: "2026-12-05T00:00:00Z", to: at, points: [
      { metric: "omem.health.search", dims: { m: "n", stage: "lookup" }, value: 5 },
      { metric: "omem.health.search", dims: { m: "ms" }, value: 12.5 },
      { metric: "omem.health.memory", dims: { m: "rss_mb", process: "main" }, value: 100 },
      { metric: "omem.health.search", dims: { m: "max_ms" }, value: 9 },
    ] })];
  const result = metrics(events);
  expect(result.filter(m => "gauge" in m).map(m => m.name)).toEqual(["omem.usage.context_used", "omem.usage.context_size", "omem.health.memory.rss_mb", "omem.health.search.max_ms"]);
  const count = result.find(m => m.name === "omem.health.search.n")!;
  expect(count).toMatchObject({ sum: { isMonotonic: true, aggregationTemporality: 1, dataPoints: [{ asDouble: 5, startTimeUnixNano: "1796428800000000000" }] } });
  expect(result.find(m => m.name === "omem.health.search.ms")).toMatchObject({ unit: "ms" });
  expect(batchSchema.safeParse(toOtlp(events)).success).toBe(true);
  expect(JSON.stringify(result)).not.toContain("input_tokens");
});
it("omits absent attributes and empty exports, shares resource options, and does not mutate inputs", () => {
  expect(toOtlp([])).toEqual({});
  const e = event("run.finished", { kind: "chat", role: "assistant", backend: "demo", model: "demo-model", durationMs: 0, usage: { samples: 1, contextUsed: 42 } }, { trace: runTrace, spaceId: null });
  const before = JSON.stringify(e), converted = toOtlp([e, event("future.event", { enabled: false })], { serviceName: "project-a", resource: { "deployment.environment.name": "test" } });
  const attrs = converted.traces!.resourceSpans[0].scopeSpans[0].spans[0].attributes;
  expect(attrs).toContainEqual({ key: OTLP_ATTRIBUTES.runRole, value: { stringValue: "assistant" } });
  expect(attrs).toContainEqual({ key: OTLP_ATTRIBUTES.usageContextUsed, value: { doubleValue: 42 } });
  expect(attrs.some(a => a.key === OTLP_ATTRIBUTES.space || a.key === OTLP_ATTRIBUTES.errorCode)).toBe(false);
  expect(converted.traces!.resourceSpans[0].resource).toEqual(converted.logs!.resourceLogs[0].resource);
  expect(converted.logs!.resourceLogs[0].resource.attributes).toContainEqual({ key: "service.name", value: { stringValue: "project-a" } });
  expect(JSON.stringify(e)).toBe(before);
  expect(batchSchema.safeParse(JSON.parse(JSON.stringify(converted))).success).toBe(true);
});
