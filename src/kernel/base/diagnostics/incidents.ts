import { emitTelemetry } from "../../modules/plugins/telemetry/telemetry.ts";
import { telemetryRunScope } from "../../modules/plugins/telemetry/telemetry-context.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { troubleSignature } from "./incident-text.ts";
import { newId } from "../../../core/util.ts";

export const incidentAreas = ["host", "run", "tool", "backend", "sandbox", "command", "channel", "scheduler", "sync", "plugin", "search"] as const;
export type IncidentInput = {
  area: typeof incidentAreas[number]; code: string; severity: "info" | "warn" | "error" | "fatal";
  message: string; fingerprint?: string; runId?: string | null; spaceId?: string | null;
  userId?: string | null; detail?: unknown;
};
export type Incident = IncidentInput & { id: string; fingerprint: string; count: number; firstAt: string; lastAt: string };
const WINDOW = 10 * 60_000;
export const INCIDENT_LIMIT = 20_000;

/** Logging must never replace the failure the caller is handling. */
export function recordIncident(app: App, input: IncidentInput): Incident | undefined {
  try {
    const scope = input.runId ? telemetryRunScope(app, input.runId) : {};
    input = { ...scope, ...input };
    const incident = withinTx(app.db, () => {
      const at = new Date().toISOString();
      const fingerprint = input.fingerprint ?? createHash("sha256").update(troubleSignature(input.message)).digest("hex");
      const previous = one<{ id: string; count: number; first_at: string }>(app.db,
        "select id,count,first_at from incidents where area=? and code=? and fingerprint=? and last_at>=? order by last_at desc limit 1",
        input.area, input.code, fingerprint, new Date(Date.now() - WINDOW).toISOString());
      const incident: Incident = { ...input, fingerprint, id: previous?.id ?? newId("inc"), count: (previous?.count ?? 0) + 1,
        firstAt: previous?.first_at ?? at, lastAt: at };
      if (previous) run(app.db, "update incidents set count=?,last_at=? where id=?", incident.count, at, incident.id);
      else {
        run(app.db, `insert into incidents(id,area,code,severity,message,fingerprint,run_id,space_id,user_id,detail,first_at,last_at)
          values(?,?,?,?,?,?,?,?,?,?,?,?)`, incident.id, input.area, input.code, input.severity, input.message, fingerprint,
          input.runId ?? null, input.spaceId ?? null, input.userId ?? null, input.detail === undefined ? null : JSON.stringify(input.detail), at, at);
        // The table is capped: this covering-index lookup visits at most 20,001 entries.
        run(app.db, "delete from incidents where id in (select id from incidents order by last_at desc,id limit 1 offset ?)", INCIDENT_LIMIT);
      }
      return incident;
    });
    emitTelemetry(app, `error.${input.area}`, () => ({ ...scope, spaceId: input.spaceId, userId: input.userId,
      fields: { metrics: { area: input.area, code: input.code, severity: input.severity, count: incident.count, firstAt: incident.firstAt, lastAt: incident.lastAt },
        meta: { message: input.message, fingerprint: createHash("sha256").update(incident.fingerprint).digest("hex") } } }));
    return incident;
  } catch (error) { console.error("[omem] 记录错误失败", error); }
}

export function cleanupIncidents(app: App, at = Date.now()) {
  run(app.db, "delete from incidents where last_at<?", new Date(at - 30 * 86400_000).toISOString());
}

export const incidentQuery = z.object({
  area: z.enum(incidentAreas).optional(), since: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export function listIncidents(app: App, query: z.infer<typeof incidentQuery>) {
  const where: string[] = [], params: (string | number)[] = [];
  if (query.area) { where.push("area=?"); params.push(query.area); }
  if (query.since) { where.push("last_at>=?"); params.push(new Date(query.since).toISOString()); }
  return all(app.db, `select id,area,code,severity,message,fingerprint,run_id runId,space_id spaceId,user_id userId,
    detail,count,first_at firstAt,last_at lastAt from incidents ${where.length ? "where " + where.join(" and ") : ""}
    order by last_at desc limit ?`, ...params, query.limit);
}

/** Node's monitor sees both uncaught exceptions and default-fatal rejections without handling them. */
export function installIncidentHandlers(app: App) {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return;
  const handler = (error: Error, origin: string) => {
    recordIncident(app, { area: "host", code: origin === "unhandledRejection" ? "unhandled-rejection" : "uncaught",
      severity: origin === "unhandledRejection" ? "error" : "fatal", message: error.message, detail: error.stack });
  };
  process.on("uncaughtExceptionMonitor", handler);
  app.events.once("close", () => process.off("uncaughtExceptionMonitor", handler));
}
