import { AsyncLocalStorage } from "node:async_hooks";
import type { App } from "../../core/app.ts";

/** A peer can ask an Agent without becoming a member of the spaces it shares.
 * The consultation and the HTTP requests bearing its tool token are separate async chains. */
type ReadGrant = {
  app: App;
  userId: string;
  spaces: () => string[];
  active: boolean;
};
const current = new AsyncLocalStorage<ReadGrant>();
const running = new Map<string, ReadGrant>();

export function consultationSpaces(app: App, userId: string) {
  const grant = current.getStore();
  if (!grant || grant.app !== app || grant.userId !== userId) return null;
  return grant.active ? grant.spaces() : [];
}

export async function withConsultation<T>(app: App, userId: string, spaces: () => string[],
  work: (bind: (runId: string) => void) => Promise<T>) {
  const grant: ReadGrant = { app, userId, spaces, active: true };
  let id: string | undefined;
  try {
    return await current.run(grant, () => work(runId => {
      id = runId;
      running.set(runId, grant);
    }));
  } finally {
    grant.active = false;
    if (id) running.delete(id);
  }
}

export function withConsultationTool<T>(ctx: { app: App; userId?: string | null; runId: string | null }, work: () => T): T {
  const grant = ctx.runId && running.get(ctx.runId);
  if (grant && grant.app === ctx.app && grant.userId === ctx.userId) return current.run(grant, work);
  return current.getStore() ? current.exit(work) : work();
}
