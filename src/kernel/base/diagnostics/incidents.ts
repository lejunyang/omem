import { emitTelemetry } from "../../modules/plugins/telemetry/telemetry.ts";
import { telemetryRunScope } from "../../modules/plugins/telemetry/telemetry-context.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all, dbAfter, inTx, one, run, withinTx } from "../../../core/db.ts";
import { isDbBusy } from "../../db/busy.ts";
import { currentTurn } from "../../db/turn.ts";
import { runAudience, spacePredicate, spacesWith } from "../../identity/permissions.ts";
import { runPredicate } from "../../identity/run-scope.ts";
import { troubleSignature } from "./incident-text.ts";
import { newId } from "../../../core/util.ts";
import { runDataSince } from "../retention.ts";

export const incidentAreas = ["host", "run", "tool", "backend", "sandbox", "command", "channel", "scheduler", "sync", "plugin", "search"] as const;
export type IncidentInput = {
  area: typeof incidentAreas[number]; code: string; severity: "info" | "warn" | "error" | "fatal";
  message: string; fingerprint?: string; runId?: string | null; spaceId?: string | null;
  userId?: string | null; detail?: unknown;
};
export type Incident = IncidentInput & { id: string; fingerprint: string; count: number; firstAt: string; lastAt: string };
const WINDOW = 10 * 60_000;
export const INCIDENT_LIMIT = 20_000;
/** A step given up because the database was busy, with the service going on (installIncidentHandlers). */
export const BUSY_STEP = "db-busy";

/** Logging must never replace the failure the caller is handling. */
export async function recordIncident(app: App, input: IncidentInput): Promise<Incident | undefined> {
  try {
    const scope = input.runId ? await telemetryRunScope(app, input.runId) : {};
    input = { ...scope, ...input };
    const write = () => withinTx(app.db, async () => {
      const at = new Date().toISOString();
      const fingerprint = input.fingerprint ?? createHash("sha256").update(troubleSignature(input.message)).digest("hex");
      const previous = await one<{ id: string; count: number; first_at: string }>(app.db,
        `select id,count,first_at from incidents where area=? and code=? and fingerprint=? and last_at>=?
         and coalesce(run_id,'')=? and coalesce(space_id,'')=? and coalesce(user_id,'')=?
         order by last_at desc limit 1`,
        input.area, input.code, fingerprint, new Date(Date.now() - WINDOW).toISOString(),
        input.runId ?? "", input.spaceId ?? "", input.userId ?? "");
      const incident: Incident = { ...input, fingerprint, id: previous?.id ?? newId("inc"), count: (previous?.count ?? 0) + 1,
        firstAt: previous?.first_at ?? at, lastAt: at };
      if (previous) await run(app.db, "update incidents set count=?,last_at=? where id=?", incident.count, at, incident.id);
      else {
        await run(app.db, `insert into incidents(id,area,code,severity,message,fingerprint,run_id,space_id,user_id,detail,first_at,last_at)
          values(?,?,?,?,?,?,?,?,?,?,?,?)`, incident.id, input.area, input.code, input.severity, input.message, fingerprint,
          input.runId ?? null, input.spaceId ?? null, input.userId ?? null, input.detail === undefined ? null : JSON.stringify(input.detail), at, at);
        // The table is capped: this covering-index lookup visits at most 20,001 entries.
        await run(app.db, "delete from incidents where id in (select id from incidents order by last_at desc,id limit 1 offset ?)", INCIDENT_LIMIT);
      }
      return incident;
    });
    // From what only reads (dbRead), in a turn of its own: a write of the reader's would make it start over, in a turn.
    const incident = await (currentTurn() ? write() : dbAfter(write));
    emitTelemetry(app, `error.${input.area}`, () => ({ ...scope, spaceId: input.spaceId, userId: input.userId,
      fields: { metrics: { area: input.area, code: input.code, severity: input.severity, count: incident.count, firstAt: incident.firstAt, lastAt: incident.lastAt },
        meta: { message: input.message, fingerprint: createHash("sha256").update(incident.fingerprint).digest("hex") } } }));
    return incident;
  } catch (error) { console.error("[omem] 记录错误失败", error); }
}

export async function cleanupIncidents(app: App, at = Date.now()) {
  await run(app.db, "delete from incidents where last_at<?", runDataSince(at));
}

export const incidentQuery = z.object({
  area: z.enum(incidentAreas).optional(), since: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
/** Filter before grouping and pagination. Legacy host summaries may contain titles from several runs. */
export async function incidentVisibility(app: App, userId: string) {
  const viewer = await runAudience(app, userId);
  if (!viewer) return { sql: "1=1", params: [] };
  const spaces = spacePredicate(await spacesWith(app, userId, "space.read"));
  const runs = runPredicate(viewer, "r");
  return {
    sql: `(space_id is null or ${spaces.sql})
      and (run_id is null or exists (select 1 from runs r where r.id=incidents.run_id and ${runs.sql}))
      and (run_id is not null or space_id is not null or user_id is null or user_id=?)
      and not (area='host' and code='health-run-setup')`,
    params: [...spaces.params, ...runs.params, userId],
  };
}

export async function listIncidents(app: App, query: z.infer<typeof incidentQuery>, userId: string) {
  const scope = await incidentVisibility(app, userId);
  const where = [scope.sql], params = [...scope.params];
  if (query.area) { where.push("area=?"); params.push(query.area); }
  if (query.since) { where.push("last_at>=?"); params.push(new Date(query.since).toISOString()); }
  return all(app.db, `select id,area,code,severity,message,fingerprint,run_id runId,space_id spaceId,user_id userId,
    detail,count,first_at firstAt,last_at lastAt from incidents where ${where.join(" and ")}
    order by last_at desc limit ?`, ...params, query.limit);
}

/**
 * An error nobody caught, thrown or rejected. It ends the service, as Node does by default: what it left half
 * done is unknown. The exception is a write the database was too busy to take: the statement did nothing and
 * no transaction is open, so only that step is lost and everyone else's work goes on.
 */
export function installIncidentHandlers(app: App) {
  if (process.env.VITEST || process.env.NODE_ENV === "test") return;
  const survivable = (error: unknown) => { try { return isDbBusy(error) && !inTx(app.db); } catch { return false; } };
  const note = async (error: Error, origin: string) => {
    if (survivable(error)) {
      console.error("[omem] 数据库忙，有一步没有做成，服务继续：", error);
      await recordIncident(app, { area: "host", code: BUSY_STEP, severity: "error", message: error.message, detail: error.stack });
      return;
    }
    await recordIncident(app, { area: "host", code: origin === "unhandledRejection" ? "unhandled-rejection" : "uncaught",
      severity: origin === "unhandledRejection" ? "error" : "fatal", message: error?.message ?? String(error), detail: error?.stack });
    process.exit(1);
  };
  const handler = (error: Error, origin: string) => {
    const goesOn = survivable(error);
    if (!goesOn) {
      console.error(error);
      // It ends whether or not this can still be written down.
      setTimeout(() => process.exit(1), 3000);
    }
    dbAfter(() => note(error, origin)).catch((e) => { console.error("[omem] 没能记下这次异常：", e); if (!goesOn) process.exit(1); });
  };
  process.on("uncaughtException", handler);
  app.events.once("close", () => process.off("uncaughtException", handler));
}
