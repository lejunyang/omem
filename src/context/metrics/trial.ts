import type { App } from "../../core/app.ts";
import { isWholeDay, ofBasis } from "./basis.ts";
import { crossing, dimsKey, metricPoints, RECENT_POINTS, type Metric, type MetricPoint } from "./metrics.ts";

const DAYS = 30;
/** Of a metric split many ways too: what that month's figures are held against has to be among them. */
const POINTS = 20_000;
/** When a change would have been told, by the time of the figure. `days`: how many of the last thirty have figures. */
export type ThresholdTrial = { now: string[]; next: string[]; days: number };

/**
 * How often another threshold, or another figure to compare with, would have told of a change in the last month, and
 * how often the present one: the figures kept go through the steps of recordPoints one time after another. Figures of
 * the same time are told together. Only those of what it measures now.
 */
export async function trialThreshold(app: App, m: Metric, next: Pick<Metric, "threshold" | "baseline">, at = Date.now()): Promise<ThresholdTrial> {
  const since = new Date(at - DAYS * 86400_000).toISOString(), series = new Map<string, MetricPoint[]>(), days = new Set<string>();
  for (const p of ofBasis(m, await metricPoints(app, m.id, { limit: POINTS }))) {
    const key = dimsKey(p.dims), list = series.get(key);
    if (list) list.push(p); else series.set(key, [p]);
    if (p.at >= since) days.add(p.at.slice(0, 10));
  }
  const told = (by: Metric) => {
    const out = new Set<string>();
    for (const ps of series.values()) ps.forEach((p, i) => {
      if (p.at >= since && crossing(by, ps.slice(Math.max(0, i - RECENT_POINTS), i), ps.slice(Math.max(0, i + 1 - RECENT_POINTS), i + 1)).fresh) out.add(isWholeDay(m, p.at) ? p.at.slice(0, 10) : p.at);
    });
    return [...out].sort();
  };
  return { now: told(m), next: told({ ...m, ...next }), days: days.size };
}

/** In a line, for the tool that changed it. */
export function thresholdTrialText(m: Metric, t: ThresholdTrial) {
  if (!t.days) return "近 30 天没有数，没法试算新门槛会提醒几次。";
  const when = (at: string) => at.slice(5, m.schedule === "hourly" ? 16 : 10).replace("T", " ");
  const list = (xs: string[]) => (xs.length ? ` ${xs.length} 次（${xs.slice(-8).map(when).join("、")}${xs.length > 8 ? " 等" : ""}）` : "一次都不会");
  return `试算：按近 30 天里有数的 ${t.days} 天，新门槛会提醒${list(t.next)}；原来的门槛${t.now.length ? `是${list(t.now)}` : "一次都不会"}。`;
}
