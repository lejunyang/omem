/** Host telemetry is observational; callbacks have no acting user or platform connection. */
export const telemetryDomains = ["run", "tool", "usage", "error", "health", "audit", "notify", "content"] as const;
export type TelemetryDomain = typeof telemetryDomains[number];
export type TelemetryLevel = "metrics" | "meta" | "content";
export type TelemetryContent = "session" | "tool-io" | "messages";
export const telemetryTypes = [
  "run.started", "run.finished", "run.queued", "run.failover", "tool.called", "usage.recorded",
  "error.host", "error.run", "error.tool", "error.backend", "error.sandbox", "error.command", "error.channel",
  "error.scheduler", "error.sync", "error.plugin", "error.search", "health.sample", "health.alert.opened", "health.alert.closed",
  "audit.recorded", "notify.sent", "ask.opened", "ask.answered", "content.prompt", "content.text", "content.thought", "content.tool", "content.message",
] as const;
export type TelemetryType = typeof telemetryTypes[number];
export type TelemetryPattern = TelemetryType | `${TelemetryDomain}.*`;
export type TelemetryEventV1 = {
  v: 1; id: string; type: TelemetryType | "telemetry.dropped"; at: string; level: TelemetryLevel;
  node: string; spaceId: string | null;
  trace?: { traceId: string; spanId: string; parentId?: string };
  entity?: { kind: string; id: string };
  actor?: { kind: "owner" | "member" | "guest" | "system"; id?: string };
  data: Record<string, unknown>;
};
export type TelemetryContext = {
  signal: AbortSignal; settings: Record<string, unknown>;
  store: {
    get<T = unknown>(collection: string, key: string): Promise<T | null>;
    put(collection: string, key: string | null, data: unknown): Promise<string>;
    delete(collection: string, key: string): Promise<boolean>;
  };
};
export type TelemetrySubscription = {
  id: string; events: TelemetryPattern[]; batch?: { maxItems?: number; maxWaitMs?: number };
  handle(ctx: TelemetryContext, events: readonly TelemetryEventV1[]): Promise<void>;
};
