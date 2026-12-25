import { createHash } from "node:crypto";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { recordIncident } from "../../../base/diagnostics/incidents.ts";
import { classifyError } from "../../../agent/ai/ai-errors.ts";
import { emitTelemetry, hasTelemetry, type TelemetryFact, type TelemetryFields } from "./telemetry.ts";
import { telemetryRunScope } from "./telemetry-context.ts";
import type { TelemetryType } from "../../../../../packages/plugin-sdk/telemetry.ts";

type RunRow = { kind: string; role: string; title: string; profile_id: string | null; ai: string | null; error: string | null;
  created_at: string; started_at: string | null; finished_at: string | null; not_before: string | null };
type Summary = { observedFrom: string; scope: Omit<TelemetryFact, "fields">; tools: Set<string>; failedTools: number;
  usage: { samples: number; contextUsed?: number; contextSize?: number }; queueAt: Map<string, number>; queueMs: number };
const summaries = new WeakMap<App, Map<string, Summary>>();
async function summary(app: App, id: string) {
  let map = summaries.get(app);
  if (!map) summaries.set(app, map = new Map());
  let s = map.get(id);
  const scope = s ? s.scope : await telemetryRunScope(app, id);
  // The first of several events that came together made it.
  s ??= map.get(id);
  if (!s) map.set(id, s = { observedFrom: new Date().toISOString(), scope, tools: new Set(), failedTools: 0, usage: { samples: 0 }, queueAt: new Map(), queueMs: 0 });
  return s;
}
const runRow = (app: App, id: string) => one<RunRow>(app.db,
  "select kind,coalesce(json_extract(input,'$.spec'),json_extract(input,'$.agent'),kind) role,title,profile_id,ai,error,created_at,started_at,finished_at,not_before from runs where id=?", id);
const identity = (r: RunRow) => {
  const ai = r.ai ? JSON.parse(r.ai) as { profile: string; model?: string } : null;
  return { kind: r.kind, role: r.role, backend: ai?.profile ?? r.profile_id, model: ai?.model ?? null };
};

/** All status producers already meet at App.emit, including recovery and cancellation. */
export async function telemetryRunStatus(app: App, id: string, status: string) {
  try {
    if (status === "failed") {
      const r = await runRow(app, id);
      if (r?.error) await recordIncident(app, { area: "run", code: "failed", severity: "error", message: r.error, runId: id });
    }
    const type = status === "running" ? "run.started" : status === "queued" ? "run.queued" : "run.finished";
    // Taken before it is dropped below: the report is made later.
    const s = hasTelemetry(type) ? await summary(app, id) : null;
    if (s) emitTelemetry(app, type, async () => {
      const r = (await runRow(app, id))!, t = Date.parse(r.finished_at ?? new Date().toISOString());
      return { ...s.scope, fields: {
        metrics: { ...identity(r), status, ...(type === "run.queued" ? { queued: true, source: "host" } : {}),
          ...(type === "run.finished" ? {
            durationMs: r.started_at ? Math.max(0, t - Date.parse(r.started_at)) : 0,
            queueMs: Math.max(0, Date.parse(r.started_at ?? r.finished_at!) - Date.parse(r.not_before ?? r.created_at)),
            providerQueueMs: s.queueMs + [...s.queueAt.values()].reduce((ms, at) => ms + Math.max(0, t - at), 0),
            observedFrom: s.observedFrom, tools: s.tools.size, failedTools: s.failedTools, usage: s.usage,
            failure: r.error ? classifyError("", 0, r.error).kind : null,
          } : {}) }, meta: { title: r.title, ...(r.error ? { message: r.error } : {}) },
      } };
    });
    if (!["queued", "running"].includes(status)) summaries.get(app)?.delete(id);
  } catch (e) { console.error("[omem] 记录运行上报失败", e); }
}

/** Snapshot tests precede parsing, lineage queries and envelope construction on this hot path. */
export async function telemetryRunEvent(app: App, id: string, type: string, data: unknown) {
  const event: Partial<Record<string, TelemetryType>> = eventTypes;
  const target = event[type];
  const aggregate = (type === "tool" || type === "usage" || type === "queue") && hasTelemetry("run.finished");
  if (!aggregate && !(target && hasTelemetry(target)) && !(type === "tool" && hasTelemetry("content.tool"))) return;
  try {
    const d = data as Record<string, any>;
    const s = await summary(app, id);
    const stream = JSON.stringify([d.phase, d.check]);
    const send = (name: TelemetryType, fields: TelemetryFields, toolId?: string) => emitTelemetry(app, name, () => ({ ...s.scope,
      ...(toolId ? { trace: { traceId: s.scope.trace!.traceId, spanId: toolId, parentId: id } } : {}), fields }));
    if (type === "tool") {
      // ACP has a display title, not a canonical tool name. Even a single word can be user text.
      const name = d.kind ?? "tool";
      const toolId = `${id}:${createHash("sha256").update(stream).digest("hex").slice(0, 12)}:${d.id}`;
      const metrics = { name, kind: d.kind, status: d.status, ms: d.ms };
      if (d.status === "completed" || d.status === "failed") {
        if (!s.tools.has(toolId)) {
          s.tools.add(toolId); if (d.status === "failed") s.failedTools++;
          send("tool.called", { metrics: { ...metrics, success: d.status === "completed", error: d.status === "failed" ? "tool-failed" : null } }, toolId);
        }
      }
      send("content.tool", { metrics, content: { title: d.title, input: d.input, output: d.output } }, toolId);
    } else if (type === "usage" && typeof d.used === "number") {
      // A context snapshot; the run's token totals (no `used`, runs/run-tokens.ts) are not one.
      s.usage = { samples: s.usage.samples + 1, contextUsed: d.used, contextSize: d.size };
      emitTelemetry(app, "usage.recorded", async () => ({ ...s.scope, fields: { metrics: { ...identity((await runRow(app, id))!), contextUsed: d.used, contextSize: d.size } } }));
    } else if (type === "queue") {
      if (d.queued) { if (!s.queueAt.has(stream)) s.queueAt.set(stream, Date.now()); }
      else if (s.queueAt.has(stream)) { s.queueMs += Date.now() - s.queueAt.get(stream)!; s.queueAt.delete(stream); }
      send("run.queued", { metrics: { queued: d.queued, position: d.position, source: "provider" }, meta: { message: d.message } });
    } else if (type === "status" && d.failover) {
      send("run.failover", { metrics: { inScope: d.failover.inScope, pinned: d.failover.pinned, belowFloor: !!d.failover.belowFloor },
        meta: { from: d.failover.from, to: d.failover.to, message: d.failover.why, orderBy: d.failover.orderBy } });
    } else if (type === "prompt") {
      send("content.prompt", { metrics: { via: d.via, systemSent: d.systemSent, instructions: d.instructions, messageChars: d.message }, content: { texts: d.texts } });
    } else if (type === "text" || type === "thought") send(`content.${type}`, { metrics: { chars: d.text.length }, content: { text: d.text } });
  } catch (e) { console.error("[omem] 记录运行事件上报失败", e); }
}
const eventTypes: Partial<Record<string, TelemetryType>> = { tool: "tool.called", usage: "usage.recorded", queue: "run.queued", status: "run.failover", prompt: "content.prompt", text: "content.text", thought: "content.thought" };
