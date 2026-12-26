import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { all } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { pagesAtOnce } from "../backends/capacity.ts";

/** Runs that write one Wiki page each. */
export const writesPage = (kind: string) => kind === "wiki-write" || kind === "wiki-resolve";

/**
 * Queued pages whose account already writes as many as the AI it writes on allows (`pagesAtOnce`), with both numbers.
 * A batch or a plan queues a dozen at once; these wait in the queue instead of for a place at the AI halfway through a
 * page. A page counts on whose quota it spends: its own once an AI took it, else its batch's, else its person's.
 */
export async function waitingPages(app: App): Promise<Map<string, { writing: number; each: number }>> {
  const rows = await all<{ id: string; status: string; payer: string; ai: string | null }>(app.db, `select r.id, r.status, coalesce(r.payer_id, b.payer_id, r.user_id) payer, coalesce(r.ai, b.ai) ai
    from runs r left join runs b on b.id = r.parent_id where r.status in ('queued','running') and r.kind in ('wiki-write','wiki-resolve')`);
  const accounts = new Map<string, { writing: number; each: number }>();
  for (const { payer, ai } of rows.filter(r => r.status === "running")) {
    const { profile = "", model } = json<{ profile?: string; model?: string }>(ai, {});
    const on = { ...allProfiles(app.config).find(p => p.id === profile), id: profile, model } as AgentProfile;
    const w = accounts.get(payer);
    accounts.set(payer, { writing: (w?.writing ?? 0) + 1, each: Math.max(w?.each ?? 0, pagesAtOnce(app, on)) });
  }
  return new Map(rows.flatMap(({ id, status, payer }) => {
    const w = accounts.get(payer);
    return status === "queued" && w && w.writing >= w.each ? [[id, w] as const] : [];
  }));
}
