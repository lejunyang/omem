import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { OWNER, scopeFor } from "../../core/users.ts";
import { HttpError, json, newId } from "../../core/util.ts";

/** The original user controls access to the run, even while a rule is using someone else's login. */
export function runUser(app: Pick<App, "db">, id: string | null) {
  if (!id) return OWNER;
  // Older children did not persist the inherited identity. Each step looks up a single primary key.
  return one<{ user_id: string }>(app.db, `with recursive lineage(id) as (
    values(?)
    union
    select case when r.kind='code' then coalesce(json_extract(r.input,'$.continueFrom'),r.parent_id) else r.parent_id end
    from lineage l join runs r on r.id=l.id where r.user_id is null
  ) select r.user_id from lineage l join runs r on r.id=l.id where r.user_id is not null limit 1`, id)?.user_id ?? OWNER;
}

/** Intersect the snapshot taken at queue time with today's grants. Null is an unrestricted run. */
export function runSpaceLimit(app: App, id: string): string[] | null {
  const row = one<{ scope: string | null }>(app.db, "select scope from runs where id=?", id);
  if (!row) throw new HttpError(404, "找不到这次运行");
  const initial = row.scope === null ? null : json<unknown>(row.scope, []);
  const allowed = row.scope === null ? null : Array.isArray(initial) ? initial.filter((s): s is string => typeof s === "string") : [];
  return scopeFor(app, runUser(app, id), allowed);
}

export function runReadScope(app: App, id: string, requested: string[]): string[] {
  const allowed = runSpaceLimit(app, id);
  return allowed === null ? requested : requested.filter(space => allowed.includes(space));
}

type Assignment = { beneficiaryId: string; identityId: string };
export type RunSubjects = Assignment & { payerId: string | null };

/** Last assignment and the holder of the recorded model account. Historical data grants no authority. */
export function runSubjects(app: Pick<App, "db">, runId: string): RunSubjects {
  const row = one<{ user_id: string | null; beneficiary_id: string | null; identity_id: string | null; payer_id: string | null }>(
    app.db, "select user_id,beneficiary_id,identity_id,payer_id from runs where id=?", runId);
  if (!row) throw new HttpError(404, "找不到这次运行");
  const base = row.user_id ?? runUser(app, runId);
  return { beneficiaryId: row.beneficiary_id ?? base, identityId: row.identity_id ?? base, payerId: row.payer_id };
}

// Only a live, consented switch may affect a call. Never restore this map from a historical row.
type LiveAssignment = Readonly<Assignment & { grantId: string }>;
const delegated = new Map<string, LiveAssignment>();
export const activeAssignment = (id: string | null | undefined) => id ? delegated.get(id) : undefined;
export const releaseAssignment = (id: string) => delegated.delete(id);

/** The recipient at delivery time, including a live rule switch made during this turn. */
export function runBeneficiary(app: Pick<App, "db">, runId: string) {
  return activeAssignment(runId)?.beneficiaryId ?? runUser(app, runId);
}

/** Called by rules and ongoing conversations after checking consent. A null identity ends a delegation. */
export function assignRun(app: App, runId: string, identity: string | null, forMember = false) {
  const userId = runUser(app, runId);
  if (userId !== OWNER) throw new HttpError(403, "只有本人的运行可以切换成员身份");
  const identityId = identity ?? userId;
  const beneficiaryId = forMember ? identityId : userId;
  const changed = run(app.db, "update runs set beneficiary_id=?,identity_id=? where id=?", beneficiaryId, identityId, runId);
  if (!changed.changes) throw new HttpError(404, "找不到这次运行");
  if (identity && identity !== userId) delegated.set(runId, { beneficiaryId, identityId, grantId: newId("grant") });
  else releaseAssignment(runId);
}

/**
 * Who a rule's run is working as right now (run-as.ts, act_as): by run, the member it switched to;
 * absent, the owner. Process memory: a restarted run starts as the owner again. Kept apart from
 * run-as.ts so the command gate and the plugin registry can ask without loading asks and rules.
 * `forMember`: the rule's action works for that member (`runAsFor: member`), not only on their login.
 */
export const actingAs = (runId: string | null | undefined) => activeAssignment(runId)?.identityId ?? null;

type Caller = { actor?: string; userId?: string | null; runId?: string | null };
const ownersAgent = (ctx: Caller) => ctx.actor === "agent" && (ctx.userId == null || ctx.userId === OWNER);

/** Whose logins (Feishu connection, declared commands) a call in the owner's rule run uses after act_as. */
export function actingMember(ctx: Caller) {
  return ownersAgent(ctx) ? actingAs(ctx.runId) : null;
}

/**
 * The member a call works for, in a rule whose action works for the member it switches to
 * (`runAsFor: member`): their spaces bound what it reads and writes, command approvals for the caller
 * and notices go to them, and plugin code sees them as the caller. Null otherwise, including a rule
 * that only gathers with members' logins for the owner (the default).
 */
export function actingFor(ctx: Caller) {
  const a = ownersAgent(ctx) && activeAssignment(ctx.runId);
  return a && a.beneficiaryId === a.identityId ? a.beneficiaryId : null;
}

/** Whose permissions and inbox apply, even for a tool context that only carries a run id. */
export const beneficiaryFor = (ctx: Caller & { app: App }) => actingFor(ctx) ?? ctx.userId ?? runUser(ctx.app, ctx.runId ?? null);
