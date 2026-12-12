import { actingFor } from "../../kernel/identity/run-subjects.ts";
export { actingAs, actingFor, actingMember, assignRun as setActing, releaseAssignment as endActing } from "../../kernel/identity/run-subjects.ts";

/** A plugin tool's call as plugin code should see it: the member it works for is the caller (their settings, store, connections). */
export function asActing<T extends Parameters<typeof actingFor>[0]>(ctx: T): T {
  const member = actingFor(ctx);
  return member ? { ...ctx, userId: member } : ctx;
}
