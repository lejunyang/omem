import { OWNER } from "../../core/users.ts";

/**
 * Who a rule's run is working as right now (run-as.ts, act_as): by run, the member it switched to;
 * absent, the owner. Process memory: a restarted run starts as the owner again. Kept apart from
 * run-as.ts so the command gate and the plugin registry can ask without loading asks and rules.
 * `forMember`: the rule's action works for that member (`runAsFor: member`), not only on their login.
 */
const acting = new Map<string, { userId: string; forMember: boolean }>();
export const actingAs = (runId: string | null | undefined) => (runId ? acting.get(runId)?.userId ?? null : null);
export const setActing = (runId: string, userId: string, forMember = false) => acting.set(runId, { userId, forMember });
export const endActing = (runId: string) => acting.delete(runId);

const ownersAgent = (ctx: { actor?: string; userId?: string | null }) => ctx.actor === "agent" && (ctx.userId ?? OWNER) === OWNER;

/** Whose logins (Feishu connection, declared commands) a call in the owner's rule run uses after act_as. */
export function actingMember(ctx: { actor?: string; userId?: string | null; runId?: string | null }) {
  return ownersAgent(ctx) ? actingAs(ctx.runId) : null;
}

/**
 * The member a call works for, in a rule whose action works for the member it switches to
 * (`runAsFor: member`): their spaces bound what it reads and writes, command approvals for the caller
 * and notices go to them, and plugin code sees them as the caller. Null otherwise, including a rule
 * that only gathers with members' logins for the owner (the default).
 */
export function actingFor(ctx: { actor?: string; userId?: string | null; runId?: string | null }) {
  const a = ownersAgent(ctx) && ctx.runId ? acting.get(ctx.runId) : undefined;
  return a?.forMember ? a.userId : null;
}

/** A plugin tool's call as plugin code should see it: the member it works for is the caller (their settings, store, connections). */
export function asActing<T extends { actor?: string; userId?: string | null; runId?: string | null }>(ctx: T): T {
  const member = actingFor(ctx);
  return member ? { ...ctx, userId: member } : ctx;
}
