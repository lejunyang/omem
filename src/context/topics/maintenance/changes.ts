import { json, zoneLastMinute, zoneMidnight, zonedParts } from "../../../core/util.ts";
import type { FieldValue } from "../../../kernel/modules/context-objects.ts";
import { digest } from "../schema.ts";
import type { Prepared, Row } from "../read.ts";
import type { Point, Policy } from "./policy.ts";

export type Wake = { key: string; from: number; end: number; date?: string; field: string; ref: string };
export type Shape = { match: boolean; fields: Record<string, string> };
const shift = (date: string, days: number) => new Date(Date.parse(date) - days * 86400_000).toISOString().slice(0, 10);

/** A condition is keyed by the actual deadline, subject and audience. Several notice periods share it. */
export function windows(p: Prepared, policy: Policy, row: Row, at: number): Wake[] {
  const r = policy.review;
  if (!r || !row.matches) return [];
  const state = row.values.find(v => v.field === "items.status" && v.state === "recorded");
  if (r.onlyOpenItem && (!state || !["open", "waiting", "snoozed"].includes(String(state.value)))) return [];
  const zone = p.ctx.app.config.timezone;
  const ref = r.onlyOpenItem && state ? state.evidence.split("#")[0] : row.ref;
  const unique = new Map<string, Wake>();
  for (const v of row.values) {
    if (v.field !== r.field || v.state !== "recorded" && v.state !== "reported" || typeof v.value !== "string") continue;
    const date = v.value.length === 10;
    const end = date ? zoneLastMinute(v.value, zone).getTime() + 60_000 : Date.parse(v.value);
    if (!Number.isFinite(end) || end <= at) continue;
    const from = date || !r.days ? zoneMidnight(shift(date ? v.value : zonedParts(end, zone).date, r.days), zone).getTime()
      : end - r.days * 86400_000;
    const key = digest([p.ctx.viewer, p.ctx.space, ref, v.field, end, v.field.startsWith("records.") ? row.ref : v.key]);
    unique.set(key, { key, from, end, date: date ? v.value : undefined, field: v.field, ref });
  }
  return [...unique.values()].sort((a, b) => a.from - b.from);
}

const content = (v: FieldValue) => [v.value, v.state, v.asOf, v.until, v.confirmedBy,
  v.field.startsWith("records.") ? null : v.key];
export function observation(p: Prepared, policy: Policy, row: Row, at: number) {
  const wake = windows(p, policy, row, at);
  const active = wake.filter(w => w.from <= at);
  const times = wake.flatMap(w => [w.from, w.end]);
  for (const v of row.values) if (v.until) times.push(Date.parse(v.until));
  for (const r of p.d.where ?? []) {
    if (r.op !== "withinDays") continue;
    for (const v of row.values) {
      if (v.field !== r.field || typeof v.value !== "string") continue;
      const zone = p.ctx.app.config.timezone;
      const day = v.value.length === 10 ? v.value : zonedParts(v.value, zone).date;
      times.push(zoneMidnight(shift(day, Number(r.value)), zone).getTime(), zoneLastMinute(day, zone).getTime() + 60_000);
    }
  }
  const next = Math.min(...times.filter(t => t > at));
  const dueAt = Number.isFinite(next) ? new Date(next).toISOString() : null;
  const shape: Shape = { match: row.matches, fields: {} };
  for (const field of policy.fields) {
    const members = row.values.filter(v => v.field === field);
    shape.fields[field] = digest([...new Set(members.map(v => digest(content(v))))].sort());
  }
  const conflicts = row.values.some(v => v.state === "conflict" && policy.fields.includes(v.field));
  const stamp = digest([row.origins, shape, conflicts, active.map(w => w.key), dueAt, row.partial]);
  return { shape, stamp, conflicts, dueAt, active };
}

/** An unrelated new source revision refreshes the pointer but does not create another change. */
export function delta(slot: Point, o: ReturnType<typeof observation>, afterStart: boolean) {
  const before = slot.digest ? json<Shape | null>(slot.digest, null) : null;
  const fields = Object.keys(o.shape.fields).filter(k => before?.fields[k] !== o.shape.fields[k]);
  if (o.shape.match && o.conflicts) return { fields, notice: "conflict" };
  if (!before) {
    if (slot.initial && !afterStart || !o.shape.match) return { fields: [], notice: null };
    return { fields, notice: "new" };
  }
  if (before.match !== o.shape.match) return { fields, notice: o.shape.match ? "entered" : "left" };
  if (fields.length && o.shape.match) return { fields, notice: "changed" };
  return { fields: [], notice: null };
}
