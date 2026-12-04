import type { TelemetryEventV1 } from "./telemetry.ts";

/** Stable attribute names shared by exporters; missing event fields are omitted. */
export const OTLP_ATTRIBUTES = {
  eventType: "omem.event.type", eventId: "omem.event.id", level: "omem.level", node: "omem.node", space: "omem.space",
  entityKind: "omem.entity.kind", entityId: "omem.entity.id", actorKind: "omem.actor.kind", actorId: "omem.actor.id",
  runKind: "omem.run.kind", runRole: "omem.run.role", runStatus: "omem.run.status", runDurationMs: "omem.run.duration_ms",
  runQueueMs: "omem.run.queue_ms", runProviderQueueMs: "omem.run.provider_queue_ms", runTools: "omem.run.tools",
  runFailedTools: "omem.run.failed_tools", runFailure: "omem.run.failure", backend: "omem.backend", model: "omem.model",
  toolName: "omem.tool.name", toolKind: "omem.tool.kind", toolStatus: "omem.tool.status", toolMs: "omem.tool.duration_ms",
  toolSuccess: "omem.tool.success", toolError: "omem.tool.error", errorArea: "omem.error.area", errorCode: "omem.error.code",
  errorSeverity: "omem.error.severity", errorCount: "omem.error.count", errorFirstAt: "omem.error.first_at", errorLastAt: "omem.error.last_at",
  usageSamples: "omem.usage.samples", usageContextUsed: "omem.usage.context_used", usageContextSize: "omem.usage.context_size",
  healthKind: "omem.health.kind", auditAction: "omem.audit.action", auditTarget: "omem.audit.target",
  notifyKind: "omem.notify.kind", notifyUrgency: "omem.notify.urgency", notifyHeld: "omem.notify.held", notifyMuted: "omem.notify.muted",
  askKind: "omem.ask.kind", askApproved: "omem.ask.approved", droppedCount: "omem.telemetry.dropped_count", droppedSince: "omem.telemetry.dropped_since",
} as const;

export type OtlpAnyValue = { stringValue: string } | { boolValue: boolean } | { doubleValue: number }
  | { arrayValue: { values: OtlpAnyValue[] } } | { kvlistValue: { values: OtlpAttribute[] } };
export type OtlpAttribute = { key: string; value: OtlpAnyValue };
type Resource = { attributes: OtlpAttribute[] };
type Scope = { name: string };
type Trace = { traceId: string; spanId: string };
export type OtlpSpan = Trace & {
  parentSpanId?: string; name: string; kind: number; startTimeUnixNano: string; endTimeUnixNano: string;
  attributes: OtlpAttribute[]; status: { code: number };
};
export type OtlpLogRecord = Partial<Trace> & {
  timeUnixNano: string; severityNumber: number; severityText: string; body: OtlpAnyValue; attributes: OtlpAttribute[];
};
export type OtlpNumberDataPoint = {
  timeUnixNano: string; startTimeUnixNano?: string; asDouble: number; attributes: OtlpAttribute[];
};
export type OtlpMetric = { name: string; unit?: string } & (
  { gauge: { dataPoints: OtlpNumberDataPoint[] } }
  | { sum: { dataPoints: OtlpNumberDataPoint[]; aggregationTemporality: 1; isMonotonic: true } }
);
export type ExportTraceServiceRequest = { resourceSpans: { resource: Resource; scopeSpans: { scope: Scope; spans: OtlpSpan[] }[] }[] };
export type ExportLogsServiceRequest = { resourceLogs: { resource: Resource; scopeLogs: { scope: Scope; logRecords: OtlpLogRecord[] }[] }[] };
export type ExportMetricsServiceRequest = { resourceMetrics: { resource: Resource; scopeMetrics: { scope: Scope; metrics: OtlpMetric[] }[] }[] };
export type OtlpBatch = { traces?: ExportTraceServiceRequest; logs?: ExportLogsServiceRequest; metrics?: ExportMetricsServiceRequest };
/** Accept future event names without requiring a cast to the host's current union. */
export type OtlpEvent = Omit<TelemetryEventV1, "type"> & { type: string };
export type OtlpOptions = { serviceName?: string; resource?: Record<string, unknown> };

function anyValue(value: unknown): OtlpAnyValue {
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return { doubleValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.filter(v => v != null).map(anyValue) } };
  return { kvlistValue: { values: attributes(value as Record<string, unknown>) } };
}
function attributes(values: Record<string, unknown>): OtlpAttribute[] {
  return Object.entries(values).filter(([, v]) => v != null).map(([key, value]) => ({ key, value: anyValue(value) }));
}
const a = OTLP_ATTRIBUTES;
function eventAttributes(e: OtlpEvent) {
  const d = e.data, values: Record<string, unknown> = {
    [a.eventType]: e.type, [a.eventId]: e.id, [a.level]: e.level, [a.node]: e.node, [a.space]: e.spaceId,
    [a.entityKind]: e.entity?.kind, [a.entityId]: e.entity?.id, [a.actorKind]: e.actor?.kind, [a.actorId]: e.actor?.id,
    [a.backend]: d.backend, [a.model]: d.model,
  };
  const fields = (mapping: Record<string, string>, source = d) => {
    for (const [key, name] of Object.entries(mapping)) values[name] = source[key];
  };
  if (e.type.startsWith("run.") || e.type === "usage.recorded") fields({ kind: a.runKind, role: a.runRole });
  if (e.type.startsWith("run.")) {
    fields({ status: a.runStatus, durationMs: a.runDurationMs, queueMs: a.runQueueMs, providerQueueMs: a.runProviderQueueMs,
      tools: a.runTools, failedTools: a.runFailedTools, failure: a.runFailure });
    if (d.usage) fields({ samples: a.usageSamples, contextUsed: a.usageContextUsed, contextSize: a.usageContextSize }, d.usage as Record<string, unknown>);
  }
  if (e.type === "usage.recorded") fields({ contextUsed: a.usageContextUsed, contextSize: a.usageContextSize });
  if (e.type === "tool.called" || e.type === "content.tool") fields({ name: a.toolName, kind: a.toolKind,
    status: a.toolStatus, ms: a.toolMs, success: a.toolSuccess, error: a.toolError });
  if (e.type.startsWith("error.")) fields({ area: a.errorArea, code: a.errorCode, severity: a.errorSeverity,
    count: a.errorCount, firstAt: a.errorFirstAt, lastAt: a.errorLastAt });
  if (e.type.startsWith("health.alert.")) fields({ kind: a.healthKind });
  if (e.type === "audit.recorded") fields({ action: a.auditAction, target: a.auditTarget });
  if (e.type === "notify.sent") fields({ kind: a.notifyKind, urgency: a.notifyUrgency, held: a.notifyHeld, muted: a.notifyMuted });
  if (e.type.startsWith("ask.")) fields({ kind: a.askKind, approved: a.askApproved });
  if (e.type === "telemetry.dropped") fields({ count: a.droppedCount, since: a.droppedSince });
  return attributes(values);
}

/** FNV-1a 128 over UTF-8, truncated for span ids. No Node or browser runtime dependencies. */
function idHex(id: string, length: number) {
  let hash = 0x6c62272e07bb014262b821756295c58dn;
  for (const byte of new TextEncoder().encode(id)) hash = BigInt.asUintN(128, (hash ^ BigInt(byte)) * 0x1000000000000000000013bn);
  return hash.toString(16).padStart(32, "0").slice(0, length);
}
const nano = (ms: number) => (BigInt(Math.trunc(ms)) * 1_000_000n + BigInt(Math.round((ms - Math.trunc(ms)) * 1_000_000))).toString();
const time = (iso: string) => nano(Date.parse(iso));
const trace = (e: OtlpEvent): Partial<Trace> => e.trace ? { traceId: idHex(e.trace.traceId, 32), spanId: idHex(e.trace.spanId, 16) } : {};
function span(e: OtlpEvent): OtlpSpan {
  const end = Date.parse(e.at), d = e.data, tool = e.type === "tool.called";
  const duration = (tool ? d.ms : d.durationMs) as number | undefined;
  const start = typeof d.startedAt === "string" ? Date.parse(d.startedAt) : end - (duration ?? 0);
  return {
    ...trace(e) as Trace, ...(e.trace!.parentId ? { parentSpanId: idHex(e.trace!.parentId, 16) } : {}),
    name: tool ? String(d.name ?? "tool.called") : String(d.kind ?? "run"), kind: 1,
    startTimeUnixNano: nano(start), endTimeUnixNano: nano(end), attributes: eventAttributes(e),
    status: { code: d.status === "failed" || d.success === false ? 2 : 1 },
  };
}
function log(e: OtlpEvent): OtlpLogRecord {
  const severity = e.data.severity as string | undefined
    ?? (e.type.startsWith("error.") ? "error" : e.type === "health.alert.opened" || e.type === "telemetry.dropped" || e.type === "run.failover" ? "warn" : "info");
  const severityNumber = { trace: 1, debug: 5, info: 9, warn: 13, error: 17, fatal: 21 }[severity] ?? 9;
  const d = e.data;
  const body = e.type === "content.prompt" ? d.texts : e.type === "content.tool" ? { input: d.input, output: d.output }
    : e.type.startsWith("content.") ? d.text : d.message ?? d.title ?? d;
  return { ...trace(e), timeUnixNano: time(e.at), severityNumber, severityText: severity.toUpperCase(),
    body: anyValue(body ?? {}), attributes: eventAttributes(e) };
}
const sums = new Set(["stalls", "stall_ms", "long", "n", "slow", "partial", "ms", "stage_n", "stage_ms", "crashes", "started", "wait_s", "failed"]);

/** Convert an event batch to OTLP/HTTP JSON. Does not retain started events or send requests. */
export function toOtlp(events: readonly OtlpEvent[], options: OtlpOptions = {}): OtlpBatch {
  const spans: OtlpSpan[] = [], logs: OtlpLogRecord[] = [], metrics = new Map<string, OtlpMetric>();
  const point = (name: string, value: number, e: OtlpEvent, sum = false, dims: Record<string, string> = {}, unit?: string) => {
    let metric = metrics.get(name);
    if (!metric) {
      metric = sum ? { name, unit, sum: { aggregationTemporality: 1, isMonotonic: true, dataPoints: [] } } : { name, unit, gauge: { dataPoints: [] } };
      metrics.set(name, metric);
    }
    const dataPoint: OtlpNumberDataPoint = { asDouble: value, timeUnixNano: time(typeof e.data.to === "string" ? e.data.to : e.at),
      attributes: [...eventAttributes(e), ...attributes(Object.fromEntries(Object.entries(dims).map(([k, v]) => [`omem.health.${k}`, v])))] };
    if (sum) dataPoint.startTimeUnixNano = time(e.data.from as string);
    ("sum" in metric ? metric.sum : metric.gauge).dataPoints.push(dataPoint);
  };
  for (const e of events) {
    if (e.type === "run.started") continue;
    if ((e.type === "run.finished" || e.type === "tool.called") && e.trace) spans.push(span(e));
    else if (e.type === "usage.recorded") {
      for (const field of ["contextUsed", "contextSize"] as const) {
        if (typeof e.data[field] === "number") point(field === "contextUsed" ? a.usageContextUsed : a.usageContextSize, e.data[field], e);
      }
    } else if (e.type === "health.sample") {
      for (const p of e.data.points as { metric: string; dims: Record<string, string>; value: number }[]) {
        const { m, ...dims } = p.dims;
        const unit = m.endsWith("_ms") || m === "ms" ? "ms" : m.endsWith("_s") ? "s" : m.endsWith("_mb") ? "MB" : undefined;
        point(`${p.metric}.${m}`, p.value, e, sums.has(m), dims, unit);
      }
    } else logs.push(log(e));
  }
  const resource = { attributes: attributes({ "service.name": options.serviceName ?? "omem", ...options.resource }) };
  const scope = { name: "@omem-ai/plugin-sdk" };
  return {
    ...(spans.length ? { traces: { resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] } } : {}),
    ...(logs.length ? { logs: { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: logs }] }] } } : {}),
    ...(metrics.size ? { metrics: { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: [...metrics.values()] }] }] } } : {}),
  };
}
