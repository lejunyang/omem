import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { can, runAudience } from "../../../kernel/identity/permissions.ts";
import { runPredicate, type RunAudience } from "../../../kernel/identity/run-scope.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { CAPABILITY_KINDS, decidesProfileChanges } from "./deciders.ts";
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

/**
 * The proposals that reach the deciders reach them as they reach the owner: a source the host account can see now
 * (the expiry notice picks them the same way, src/loops/improve/proposals/expiry.ts). Without a host, none.
 */
export async function routedProposalSource(app: App, table: "p" | "profile_proposals" = "p") {
  let host: string;
  try { host = (await hostAccount(app)).userId; } catch { return { sql: "0=1", params: [] }; }
  return visibleProposalSource(await runAudience(app, host), table);
}

export const profileChangeKind = "profile.change";
/** The unified detail of one proposal, or the list of this kind for several (web Evolution.vue `?proposal=`, `?kind=`). */
export const profileChangeLink = (ids: string[]) => ids.length === 1
  ? `#/evolution?proposal=${encodeURIComponent(`${profileChangeKind}:${ids[0]}`)}`
  : `#/evolution?kind=${encodeURIComponent(profileChangeKind)}`;

type Filter = {
  id?: string;
  target?: string;
  state?: string;
  cursor?: { createdAt: string; kind: string; id: string };
  limit: number;
};

/**
 * The owner reads every profile proposal their sources allow. A member can read their own suggested team-skill edit;
 * someone who decides prompt and settings proposals (deciders.ts) reads those waiting and those they decided, never
 * the ones a review applied, undid or revised (the profile's learning history). Personal shares have their own recipients.
 */
export async function profileChanges(app: App, reader: { userId: string; audience?: RunAudience }, query: Filter) {
  const { userId } = reader;
  const source = visibleProposalSource(reader.audience ?? await runAudience(app, userId));
  const where: string[] = [], params: (string | number)[] = [];
  if (canReadProfileDetails(userId)) {
    where.push(source.sql, "p.kind <> 'share'");
    params.push(...source.params);
  } else {
    const drafts = await can(app, userId, "profiles.changes.view") || await can(app, userId, "profiles.proposals.edit");
    const authored = drafts ? ` or (p.kind in ('prompt','settings') and r.user_id=? and coalesce(r.beneficiary_id,r.user_id)=r.user_id and coalesce(r.identity_id,r.user_id)=r.user_id)` : "";
    const own = `(${source.sql} and ((p.kind = 'skill' and json_extract(p.body,'$.from') = ?)${authored}))`;
    params.push(...source.params, userId, ...(drafts ? [userId] : []));
    if (await decidesProfileChanges(app, userId)) {
      const routed = await routedProposalSource(app);
      where.push(`(${own} or (p.kind in (${CAPABILITY_KINDS.map(() => "?").join(",")}) and (p.status = 'pending' or p.resolved_by = ?) and (${source.sql} or ${routed.sql})))`);
      params.push(...CAPABILITY_KINDS, userId, ...source.params, ...routed.params);
    } else where.push(own);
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
