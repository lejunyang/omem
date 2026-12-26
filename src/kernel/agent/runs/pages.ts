import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { all } from "../../../core/db.ts";
import { json } from "../../../core/util.ts";
import { pagesAtOnce } from "../backends/capacity.ts";

/** Runs that write one Wiki page each. */
export const PAGE_KINDS: ReadonlySet<string> = new Set(["wiki-write", "wiki-resolve"]);
/** Whose quota a page's run spends: its own once an AI took it, else its batch's, else its person's. */
export const payerSql = (t: string) => `coalesce(${t}.payer_id, (select b.payer_id from runs b where b.id = ${t}.parent_id), ${t}.user_id)`;

/**
 * The accounts writing pages now: how many, and how many the AI they write on allows (`pagesAtOnce`). A batch or a
 * plan queues a dozen at once; those beyond it wait in the queue instead of for a place at the AI halfway through a page.
 */
export async function pageWriters(app: App): Promise<Map<string, { writing: number; each: number }>> {
  const rows = await all<{ payer: string; ai: string | null; n: number }>(app.db, `select ${payerSql("r")} payer, coalesce(r.ai, (select b.ai from runs b where b.id = r.parent_id)) ai, count(*) n
    from runs r where r.status = 'running' and r.kind in ('wiki-write','wiki-resolve') group by 1, 2`);
  const writers = new Map<string, { writing: number; each: number }>();
  for (const { payer, ai, n } of rows) {
    const { profile = "", model } = json<{ profile?: string; model?: string }>(ai, {});
    const on = { ...allProfiles(app.config).find(p => p.id === profile), id: profile, model } as AgentProfile;
    const w = writers.get(payer);
    writers.set(payer, { writing: (w?.writing ?? 0) + n, each: Math.max(w?.each ?? 0, pagesAtOnce(app, on)) });
  }
  return writers;
}
