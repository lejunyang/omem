import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { runAudience } from "../../../kernel/identity/permissions.ts";
import { runPredicate, type RunAudience } from "../../../kernel/identity/run-scope.ts";
import { canReadProfileDetails, type ProposalKind } from "./store.ts";

export type ProfileChangeRow = {
  id: string; target: string; kind: Exclude<ProposalKind, "share">; title: string; body: string; reason: string;
  status: "pending" | "applied" | "rejected" | "expired"; run_id: string | null; created_at: string;
  resolved_by: string | null; resolved_at: string | null; run_user: string | null;
};

/** A missing link is allowed. A linked run must still be visible, including every space in its snapshot. */
export function visibleProposalSource(viewer: RunAudience | undefined, table: "p" | "profile_proposals" = "p") {
  if (!viewer) return { sql: "1=1", params: [] };
  const source = runPredicate(viewer, "origin");
  return { sql: `(${table}.run_id is null or exists (select 1 from runs origin where origin.id=${table}.run_id and ${source.sql}))`, params: source.params };
}

export const profileChangeKind = "profile.change";

type Filter = {
  id?: string;
  target?: string;
  state?: string;
  cursor?: { createdAt: string; kind: string; id: string };
  limit: number;
};

/** A member can read their own suggested team-skill edit. Personal shares have their own recipients. */
export function profileChanges(app: App, reader: { userId: string; audience?: RunAudience }, query: Filter) {
  const { userId } = reader;
  const source = visibleProposalSource(reader.audience ?? runAudience(app, userId));
  const where = [source.sql], params = [...source.params];
  if (canReadProfileDetails(userId)) where.push("p.kind <> 'share'");
  else {
    where.push("p.kind = 'skill' and json_extract(p.body,'$.from') = ?");
    params.push(userId);
  }
  if (query.id !== undefined) { where.push("p.id=?"); params.push(query.id); }
  if (query.target !== undefined) { where.push("p.target=?"); params.push(query.target); }
  if (query.state !== undefined) { where.push("p.status=?"); params.push(query.state); }
  const cursor = query.cursor;
  if (cursor) {
    where.push("(p.created_at < ? or (p.created_at = ? and (? < ? or (? = ? and p.id > ?))))");
    params.push(cursor.createdAt, cursor.createdAt, cursor.kind, profileChangeKind, cursor.kind, profileChangeKind, cursor.id);
  }
  return all<ProfileChangeRow>(app.db,
    `select p.id,p.target,p.kind,p.title,p.body,p.reason,p.status,p.run_id,p.created_at,
       p.resolved_by,p.resolved_at,r.user_id run_user from profile_proposals p left join runs r on r.id=p.run_id
     where ${where.join(" and ")} order by p.created_at desc,p.id limit ?`, ...params, query.limit);
}
