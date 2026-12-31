import { databaseSelection } from "../../../kernel/db/sql-driver/config.ts";
import type { App } from "../../../core/app.ts";
import { recordIncident } from "../../../kernel/base/diagnostics/incidents.ts";
import type { TextRankingSelection } from "./postgres-text-ranking.ts";
import type { PostgresTextState } from "./postgres-text-state.ts";
export type PostgresTextStatus = { selection: TextRankingSelection; state?: PostgresTextState; error?: string };
const statuses = new WeakMap<Pick<App, "config">, PostgresTextStatus>();
export function postgresTextStatus(app: Pick<App, "config">) { return databaseSelection(app.config.database).backend === "postgres" ? statuses.get(app) : undefined; }
export async function recordPostgresTextStatus(app: App, status: PostgresTextStatus) {
  const previous = statuses.get(app);
  statuses.set(app, status);
  if (status.selection.fallback && JSON.stringify(previous?.selection.fallback) !== JSON.stringify(status.selection.fallback)) await recordIncident(app, { area: "search", code: "postgres-text-ranking-fallback", severity: "warn",
    message: `${status.selection.fallback.requested} 全文排序不可用，已退回 ${status.selection.ranking}。${status.selection.fallback.reason}。${status.selection.reason}`,
    fingerprint: status.selection.fallback.requested });
}
export function postgresTextStatusLine(app: Pick<App, "config">) {
  const status = postgresTextStatus(app);
  if (!status) return undefined;
  return `PostgreSQL 全文排序：${status.selection.ranking}（${status.selection.reason}）${status.state?.building ? `；正在从 ${status.state.active ?? "空索引"} 重建为 ${status.state.building}` : ""}${status.error ? `；${status.error}` : ""}`;
}
