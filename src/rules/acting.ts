import type { App } from "../core/app.ts";
import { OWNER } from "../core/users.ts";
import { activeAssignment, runUser } from "../kernel/identity/run-subjects.ts";
export { assignRun as setActing, releaseAssignment as endActing } from "../kernel/identity/run-subjects.ts";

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

/** A plugin tool's call as plugin code should see it: the member it works for is the caller (their settings, store, connections). */
export function asActing<T extends Caller>(ctx: T): T {
  const member = actingFor(ctx);
  return member ? { ...ctx, userId: member } : ctx;
}
