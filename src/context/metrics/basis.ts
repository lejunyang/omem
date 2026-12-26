import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { localStamp, now } from "../../core/util.ts";
import type { Metric } from "./metrics.ts";

/**
 * When a metric began to measure something else (口径变了: another unit, a script that counts another way): its figures
 * from then on are a basis of their own. The older ones stay, drawn apart, and nothing newer is held against them:
 * no usual value, no threshold (docs/v2/context/script-metrics.md).
 */
export type BasisChange = {
  /** The moment, for figures with a time of their own; the first day, for figures of a whole day. */
  at: string; day: string;
  /** What the older figures are, for a person. */
  note: string;
};

const HOUR = 3600_000, DAY = 86400_000;
export const WHOLE_DAY = /^\d{4}-\d\d-\d\d(T00:00(:00(\.0+)?)?(Z|[+-]\d\d:?\d\d)?)?$/;
type Of = Pick<Metric, "schedule" | "providerId" | "changedBasis">;

/** Midnight denotes the written calendar day unless the series measures individual hours. */
export const isDayInput = (m: Pick<Of, "schedule">, at: string) => m.schedule !== "hourly" && WHOLE_DAY.test(at);
/** Providers store days as dates and timed readings as ISO instants, even at UTC midnight. */
export const isWholeDay = (m: Pick<Of, "schedule" | "providerId">, at: string) => isDayInput(m, at) && !(m.providerId && at.endsWith(".000Z"));
const since = (m: Of, c: BasisChange, at: string) => (isWholeDay(m, at) ? at.slice(0, 10) >= c.day : Date.parse(at) >= Date.parse(c.at));
/** Whether a figure is of what the metric measures now. */
export const current = (m: Of, at: string) => !m.changedBasis?.length || since(m, m.changedBasis.at(-1)!, at);
export const ofBasis = <P extends { at: string }>(m: Of, points: P[]) => (m.changedBasis?.length ? points.filter((p) => current(m, p.at)) : points);

/** Where the older figures end on a chart: at the first label of each change that has figures on both sides. */
export function basisMarks(m: Of, points: { at: string }[], label: (at: string) => string) {
  return (m.changedBasis ?? []).flatMap((c) => {
    const after = points.filter((p) => since(m, c, p.at));
    return after.length && after.length < points.length ? [{ label: label(after.map((p) => p.at).sort()[0]), text: "口径变了" }] : [];
  });
}

/** The change, from right after the newest figure there is; none while the last change has no figure of its own yet. */
export async function changeBasis(app: App, m: Pick<Metric, "id" | "schedule" | "providerId" | "changedBasis" | "script">, note: string): Promise<BasisChange[] | undefined> {
  const newest = (await one<{ at: string | null }>(app.db, "select max(at) at from metric_points where metric_id = ?", m.id))?.at;
  if (!newest || !current(m, newest)) return m.changedBasis;
  const zone = app.config.timezone, day = (at: string) => localStamp(at, zone).slice(0, 10);
  const at = m.schedule === "hourly" ? new Date(Math.floor(Date.parse(newest) / HOUR) * HOUR + HOUR).toISOString() : now();
  // A script gives whole days: what it says of a day there is already a figure for does not replace it.
  const whole = m.schedule !== "hourly" && (m.script || isWholeDay(m, newest));
  return [...(m.changedBasis ?? []), { at, day: whole ? new Date(Date.parse(newest.slice(0, 10)) + DAY).toISOString().slice(0, 10) : day(at), note }];
}
