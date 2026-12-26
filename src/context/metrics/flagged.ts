import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { json } from "../../core/util.ts";
import { changeOf, describeChange, dimsText, listMetrics, seriesPoints, type Metric } from "./metrics.ts";

/** Active metrics with a point recorded in the period whose series' newest point is past its threshold; `at`: when that point was recorded. */
export async function flaggedMetrics(app: App, since: string, opts: { until?: string; spaces?: string[] } = {}): Promise<{ metric: Metric; dims: string; at: string; line: string }[]> {
  const out: { metric: Metric; dims: string; at: string; line: string }[] = [];
  for (const m of await listMetrics(app, { activeOnly: true, spaces: opts.spaces })) {
    if (!m.lastAt || m.lastAt < since) continue;
    // Only the series that got a point since: one not taken again says nothing new.
    const series = await all<{ dims: string; at: string }>(app.db, "select dims, max(created_at) at from metric_points where metric_id = ? and created_at >= ? and created_at < ? group by dims order by dims", m.id, since, opts.until ?? "9999");
    for (const s of series) {
      const dims = json<Record<string, string>>(s.dims, {});
      const c = changeOf(m, await seriesPoints(app, m, dims));
      if (!c?.flagged) continue;
      out.push({ metric: m, dims: s.dims, at: s.at, line: `- ${dimsText(dims)}${describeChange(m, c)}（${m.id}${m.itemId ? `，事项 ${m.itemId}` : ""}${m.contextId ? `，关注 ${m.contextId}` : ""}）` });
    }
  }
  return out;
}
