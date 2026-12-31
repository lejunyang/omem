import type { App } from "../../../core/app.ts";
import { all, stmt } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import { recordSearchCites } from "../../search/search-log.ts";

/**
 * How often a source is cited: by answers (assistant messages, `source_cites`) and by Wiki pages
 * (`page_cites`). A source that keeps being used as evidence gets a light, bounded ranking boost:
 *
 *   boost = 1 + 0.1 × min(1, ln(1 + n) / ln(1 + 20))
 *
 * n = distinct answers + distinct pages citing it. One citation gives ×1.023, five ×1.059, twenty or
 * more ×1.1 (the cap). It only reorders close hits; levels and notes still decide.
 */

export const CITE_CAP = 0.1;
const CITE_FULL = 20;
export const citeBoost = (n: number) => 1 + CITE_CAP * Math.min(1, Math.log(1 + Math.max(0, n)) / Math.log(1 + CITE_FULL));

/** Record the `src:` ids a text cites, under a reference such as `msg:<id>`. */
export async function recordCites(app: App, text: string, ref: string, kind = "answer", runId?: string | null) {
  if (kind === "answer") await recordSearchCites(app, runId, text);
  const ids = new Set<string>();
  for (const m of text.matchAll(/\bsrc:([A-Za-z0-9_-]+)/g)) ids.add(m[1]);
  if (text.includes("omem:")) {
    const { citedAddresses } = await import("../../shared/addresses/source.ts");
    for (const id of await citedAddresses(app, text)) ids.add(id);
  }
  if (!ids.size) return 0;
  const at = now();
  const ins = stmt(app.db, "insert or ignore into source_cites(source_id, ref, kind, at) select id, ?, ?, ? from sources where id = ?");
  let n = 0;
  for (const id of ids) n += Number((await ins.run(ref, kind, at, id)).changes);
  return n;
}

/** Citations per source: answers plus pages. */
export async function citeCounts(app: App, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!ids.length) return out;
  const list = JSON.stringify([...new Set(ids)]);
  for (const r of await all<{ source_id: string; n: number }>(app.db, "select source_id, count(*) n from source_cites where source_id in (select value from json_each(?)) group by 1", list))
    out.set(r.source_id, r.n);
  for (const r of await all<{ source_id: string; n: number }>(app.db, "select source_id, count(distinct page_id) n from page_cites where source_id in (select value from json_each(?)) group by 1", list))
    out.set(r.source_id, (out.get(r.source_id) ?? 0) + r.n);
  return out;
}
