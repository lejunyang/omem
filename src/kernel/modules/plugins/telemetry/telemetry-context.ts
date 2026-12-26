import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import type { TelemetryFact } from "./telemetry.ts";

/** At most 64 primary-key lookups; never walks run_events or the run history. */
export async function telemetryRunScope(app: App, runId: string | null | undefined): Promise<Omit<TelemetryFact, "fields">> {
  if (!runId) return {};
  const rows = await all<{ id: string; parent: string | null; space_id: string | null; user_id: string | null; kind: string }>(app.db, `
    with recursive lineage(id,depth) as (
      values(?,0) union all
      select case when r.kind='code' then coalesce(json_extract(r.input,'$.continueFrom'),r.parent_id) else r.parent_id end, l.depth+1
      from lineage l join runs r on r.id=l.id where l.depth<63
    ) select r.id, r.parent_id parent,r.space_id,r.user_id,r.kind from lineage l join runs r on r.id=l.id order by l.depth`, runId);
  const first = rows[0];
  return { spaceId: first?.space_id ?? null, userId: rows.find(r => r.user_id)?.user_id ?? null,
    ...(first?.kind === "guest" ? { actorKind: "guest" as const } : {}),
    entity: { kind: "run", id: runId }, trace: { traceId: rows.at(-1)?.id ?? runId, spanId: runId, ...(rows[1] ? { parentId: rows[1].id } : {}) } };
}

export async function telemetryMessageScope(app: App, conversationId: string, runId?: string | null) {
  const conversation = await one<{ space_id: string | null; user_id: string | null }>(app.db,
    "select space_id,user_id from conversations where id=?", conversationId);
  return { ...await telemetryRunScope(app, runId), spaceId: conversation?.space_id, userId: conversation?.user_id ?? null };
}
