import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { activeUser, canWrite, findUser, OWNER, scopeFor, turnSpaceFor } from "../../core/users.ts";
import { HttpError, json, newId } from "../../core/util.ts";

/** The original user controls access to the run, even while a rule is using someone else's login. */
export async function runUser(app: Pick<App, "db">, id: string | null) {
  if (!id) return OWNER;
  // Older children did not persist the inherited identity. Each step looks up a single primary key.
  return (await one<{ user_id: string }>(app.db, `with recursive lineage(id) as (
    values(?)
    union
    select case when r.kind='code' then coalesce(json_extract(r.input,'$.continueFrom'),r.parent_id) else r.parent_id end
    from lineage l join runs r on r.id=l.id where r.user_id is null
  ) select r.user_id from lineage l join runs r on r.id=l.id where r.user_id is not null limit 1`, id))?.user_id ?? OWNER;
}

/** A default scope covers temporary indexes through their repository, as canRead does.
 * A checkout disappearing must not hide unrelated runs. Keep explicit lists exactly as granted. */
export async function defaultRunSpaces(app: App, scope: string[] | null) {
  if (!scope?.length) return scope;
  const included = new Set(scope);
  const indexes = await all<{ id: string; settings: string }>(app.db, "select id, settings from spaces where kind = 'worktree'");
  const temporary = new Set(indexes.map(row => row.id));
  for (const { id, settings } of indexes) {
    if (!included.has(id)) continue;
    const repo = json<{ repo?: string }>(settings, {})?.repo;
    if (repo && included.has(repo) && !temporary.has(repo)) included.delete(id);
  }
  return [...included];
}

/** Intersect the snapshot taken at queue time with today's grants. Null is an unrestricted run. */
export async function runSpaceLimit(app: App, id: string): Promise<string[] | null> {
  const row = await one<{ scope: string | null }>(app.db, "select scope from runs where id=?", id);
  if (!row) throw new HttpError(404, "找不到这次运行");
  const initial = row.scope === null ? null : json<unknown>(row.scope, []);
  const allowed = row.scope === null ? null : Array.isArray(initial) ? initial.filter((s): s is string => typeof s === "string") : [];
  return scopeFor(app, await runUser(app, id), allowed);
}

export async function runReadScope(app: App, id: string, requested: string[]): Promise<string[]> {
  const allowed = await runSpaceLimit(app, id);
  return allowed === null ? requested : requested.filter(space => allowed.includes(space));
}

/** A card may carry the old task and resume the model's session. It is safe to
 * do that only for the same account with access to all of the original context.
 * A recorded loan is history, never a grant to resume as either party. */
export async function cardRunAccount(app: App, id: string, thread?: { id: string; userId: string; spaceId: string }) {
  const row = await one<{ space_id: string | null; scope: string | null }>(app.db, "select space_id,scope from runs where id=?", id);
  if (!row) return null;
  const userId = await runUser(app, id);
  if (!activeUser(await findUser(app, userId))) return null;
  const { identityId, beneficiaryId } = await runSubjects(app, id);
  if (identityId !== userId || beneficiaryId !== userId) return null;
  const current = await scopeFor(app, userId, null);
  let spaces = current;
  if (row.scope !== null) {
    const snapshot = json<unknown>(row.scope, null);
    if (!Array.isArray(snapshot) || !snapshot.every(s => typeof s === "string" && (!current || current.includes(s)))) return null;
    spaces = snapshot;
  }
  if (row.space_id && spaces && !spaces.includes(row.space_id)) return null;
  if (thread) {
    const input = json<Record<string, unknown>>((await one<{ input: string }>(app.db, "select input from runs where id=?", id))!.input, {});
    if ((input.conversationId ?? input.threadId) !== thread.id || (input.userId && input.userId !== userId)) return null;
    if (thread.userId !== userId && !await canWrite(app, userId, thread.spaceId)) return null;
    if (row.space_id && await turnSpaceFor(app, userId, thread.spaceId) !== row.space_id) return null;
    // A normal chat session cannot enforce an earlier, narrower scope.
    if (spaces) {
      const required = await defaultRunSpaces(app, current);
      if (!required || required.some(s => !spaces.includes(s))) return null;
    }
  }
  return { userId, spaceId: row.space_id, spaces };
}

/** Login callbacks may arrive after a cancellation or permission change. Older
 * connection waits without run ids may only resume the user's own visible chat. */
export async function canResumeLogin(app: App, userId: string, conversationId: string, runId?: string) {
  const thread = await one<{ user_id: string | null; space_id: string }>(app.db,
    "select user_id,space_id from conversations where id=? and status='active'", conversationId);
  if (!thread || !activeUser(await findUser(app, userId))) return false;
  const owner = thread.user_id ?? OWNER;
  if (runId === undefined) return owner === userId && !!(await scopeFor(app, userId, [thread.space_id]))?.length;
  if (!runId || !await one(app.db, "select 1 from runs where id=? and status<>'cancelled'", runId)) return false;
  return (await cardRunAccount(app, runId, { id: conversationId, userId: owner, spaceId: thread.space_id }))?.userId === userId;
}

type Assignment = { beneficiaryId: string; identityId: string };
export type RunSubjects = Assignment & { payerId: string | null };

/** Last assignment and the holder of the recorded model account. Historical data grants no authority. */
export async function runSubjects(app: Pick<App, "db">, runId: string): Promise<RunSubjects> {
  const row = await one<{ user_id: string | null; beneficiary_id: string | null; identity_id: string | null; payer_id: string | null }>(
    app.db, "select user_id,beneficiary_id,identity_id,payer_id from runs where id=?", runId);
  if (!row) throw new HttpError(404, "找不到这次运行");
  const base = row.user_id ?? await runUser(app, runId);
  return { beneficiaryId: row.beneficiary_id ?? base, identityId: row.identity_id ?? base, payerId: row.payer_id };
}

// Only a live, consented switch may affect a call. Never restore this map from a historical row.
type AssignmentGrant = { ruleId: string; requester: string; holder: string; expiresAt?: number; check: () => Promise<boolean> };
type LiveAssignment = Readonly<Assignment & { grantId: string; requester: string; grant?: AssignmentGrant }>;
const delegated = new Map<string, LiveAssignment>();
export function activeAssignment(id: string | null | undefined) {
  const current = id ? delegated.get(id) : undefined;
  const end = current?.grant?.expiresAt;
  return end !== undefined && end <= Date.now() ? undefined : current;
}

/** A revoked switch cannot silently fall back to the requester's login. The agent must switch back. */
export async function assignmentValid(id: string | null | undefined) {
  const current = id && delegated.get(id);
  if (!current || !current.grant) return true;
  if (!activeAssignment(id) || !await current.grant.check()) {
    current.grant.expiresAt = 0;
    return false;
  }
  return activeAssignment(id) === current;
}

export const canEndAssignment = (id: string | null, caller: string) => !!id && delegated.get(id)?.requester === caller;

export function revokeAssignments(ruleId: string, holder?: string) {
  for (const current of delegated.values()) {
    const grant = current.grant;
    if (grant?.ruleId === ruleId && (!holder || grant.holder === holder)) grant.expiresAt = 0;
  }
}
export const releaseAssignment = (id: string) => delegated.delete(id);

/** The recipient at delivery time, including a live rule switch made during this turn. */
export async function runBeneficiary(app: Pick<App, "db">, runId: string) {
  return activeAssignment(runId)?.beneficiaryId ?? await runUser(app, runId);
}

/** Called by rules and ongoing conversations after checking consent. A null identity ends a delegation. */
export async function assignRun(app: App, runId: string, identity: string | null, forMember = false, grant?: AssignmentGrant) {
  const userId = await runUser(app, runId);
  if (grant ? grant.requester !== userId || grant.holder !== identity || !await grant.check()
    : identity && userId !== OWNER) throw new HttpError(403, "借用账号只有本人明确同意后，才能在获准的规则里切换身份");
  const identityId = identity ?? userId;
  const beneficiaryId = forMember ? identityId : userId;
  const changed = await run(app.db, "update runs set beneficiary_id=?,identity_id=? where id=?", beneficiaryId, identityId, runId);
  if (!changed.changes) throw new HttpError(404, "找不到这次运行");
  if (identity && identity !== userId) delegated.set(runId, { beneficiaryId, identityId, grantId: newId("grant"), requester: userId, grant });
  else releaseAssignment(runId);
}

/**
 * Who a rule's run is working as right now (run-as.ts, act_as): by run, the member it switched to;
 * absent, the owner. Process memory: a restarted run starts as the owner again. Kept apart from
 * run-as.ts so the command gate and the plugin registry can ask without loading asks and rules.
 * `forMember`: the rule's action works for that member (`runAsFor: member`), not only on their login.
 */
export const actingAs = (runId: string | null | undefined) => activeAssignment(runId)?.identityId ?? null;

// Object spreads retain this call's readers. Approvals and other JSON snapshots must recheck the live assignment.
const callReaders = Symbol("callReaders");
export interface CallReaders {
  readonly [callReaders]?: readonly string[];
}

type Caller = CallReaders & { actor?: string; userId: string; runId?: string | null };
function assignmentFor(ctx: Caller) {
  const a = ctx.actor === "agent" && activeAssignment(ctx.runId);
  return a && a.requester === ctx.userId ? a : undefined;
}

/** The Feishu connection and command login selected for this rule's actual caller. */
export function actingMember(ctx: Caller) {
  return assignmentFor(ctx)?.identityId ?? null;
}

/**
 * The member a call works for, in a rule whose action works for the member it switches to
 * (`runAsFor: member`): their spaces bound what it reads and writes, command approvals for the caller
 * and notices go to them, and plugin code sees them as the caller. Null otherwise, including a rule
 * that only gathers with members' logins for the owner (the default).
 */
export function actingFor(ctx: Caller) {
  const a = assignmentFor(ctx);
  return a && a.beneficiaryId === a.identityId ? a.beneficiaryId : null;
}

/** A tool call always has a caller. A live assignment may change whose inbox it serves. */
export const beneficiaryFor = (ctx: Caller) => actingFor(ctx) ?? ctx.userId;

/** Local content must be visible to the caller and, when working for a member, to that member too. */
export function readersFor(ctx: Caller): readonly string[] {
  if (ctx[callReaders]) return ctx[callReaders];
  const member = actingFor(ctx);
  return member ? [ctx.userId, member] : [ctx.userId];
}

/** Capture before the first await, without changing a reusable tool token or the login used for delivery. */
export function pinReaders<T extends Caller>(ctx: T): T {
  return ctx[callReaders] ? ctx : { ...ctx, [callReaders]: readersFor(ctx) };
}
