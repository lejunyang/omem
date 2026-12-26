import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { runSubjects } from "../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../kernel/identity/space-jobs.ts";
import type { Metric } from "./metrics.ts";

/** Older metrics have only the defining run, or just the space. Never reassign a lost account. */
export async function metricAccount(app: App, m: Metric) {
  if (m.providerId) return m.providerUserId;
  if (m.collectorUserId) return m.collectorUserId;
  if (m.definedRun) {
    if (!await one(app.db, "select 1 from runs where id=?", m.definedRun)) return null;
    return (await runSubjects(app, m.definedRun)).beneficiaryId;
  }
  return spaceJobUser(app, m.spaceId);
}
