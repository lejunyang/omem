import { z } from "zod";
import { bootstrap } from "../../worlds/retrieval/metrics.ts";

const name = z.string().trim().min(1).max(180);
const line = z.number().int().positive().max(100_000_000);
export const reference = z.strictObject({
  kind: z.enum(["source", "memory", "page"]), id: z.string().trim().min(1).max(500),
  from: line.optional(), to: line.optional(),
}).refine(r => r.from === undefined ? r.to === undefined : r.kind === "source" && r.to !== undefined && r.from <= r.to,
  "材料行段需要同时写起止行，页和记忆按整条核实");

export type Reference = z.infer<typeof reference>;
export const keyOf = (r: Pick<Reference, "kind" | "id">) => `${r.kind}:${r.id}`;
export const address = (r: Reference) => `${keyOf(r)}${r.from ? "#L" + r.from + "-L" + r.to : ""}`;

/** All members of a group are interchangeable. Distinct groups must each be supported. */
export const criteria = z.strictObject({
  required: z.array(z.strictObject({ label: name, anyOf: z.array(reference).min(1).max(8) })).max(20),
  distractors: z.array(reference).max(20).default([]),
  gap: z.boolean().default(false),
}).superRefine((v, ctx) => {
  const bad = (message: string) => ctx.addIssue({ code: "custom", message });
  if (v.gap ? v.required.length || !v.distractors.length : !v.required.length)
    bad("普通题至少写一项必要依据。缺口题只写容易误用的可见依据");
  const refs = [...v.required.flatMap(g => g.anyOf), ...v.distractors].map(address);
  if (new Set(refs).size < refs.length) bad("同一位置只能标一次");
  if (new Set(v.required.map(g => g.label)).size !== v.required.length) bad("每项必要依据请用不同的名称");
});
export type Criteria = z.infer<typeof criteria>;
export const references = (c: Criteria) => [...c.required.flatMap(g => g.anyOf), ...c.distractors];

export type Ranked = Reference & { route?: "entry" | "verified"; later?: boolean; titleOnly?: boolean };
const first = (a: readonly Ranked[], accept: (r: Ranked) => boolean) => {
  const i = a.findIndex(accept);
  return i < 0 ? null : i + 1;
};
const meets = (r: Ranked, ref: Reference) => !r.later && !r.titleOnly && keyOf(r) === keyOf(ref) &&
  (!ref.from || !!r.from && r.from <= ref.to! && (r.to ?? r.from) >= ref.from);
export type Scores = {
  entries: number; linked: number; entryAt: number | null; originalAt: number | null;
  objectAt: number | null; firstAt: number | null; complete10: boolean | null; coverage10: number | null;
  ranks: (number | null)[]; distractions: (number | null)[]; returned: number;
};

/** Object rank de-duplicates objects. Passage rank counts every displayed result, including a wrong first section. */
export function score(c: Criteria, hits: readonly Ranked[]): Scores {
  const objects = new Map<string, Ranked>();
  for (const h of hits) if (!objects.has(keyOf(h))) objects.set(keyOf(h), h);
  const wanted = new Set(c.required.flatMap(g => g.anyOf.map(keyOf)));
  // A matching title, alias or sample question helps find the object. It does not establish any evidence.
  const entries = hits.filter(h => h.route === "entry");
  const originals = [...new Set(hits.filter(h => !h.route).map(keyOf))];
  const verified = new Set(hits.filter(h => h.route === "verified").map(address));
  const evidence = hits.filter(h => h.route !== "entry" && (h.route === "verified" || !verified.has(address(h))));
  const ranks = c.required.map(g => first(evidence, h => g.anyOf.some(r => meets(h, r))));
  const met = ranks.filter((r): r is number => r !== null);
  const found = met.filter(n => n <= 10).length;
  return {
    entries: entries.length, linked: evidence.filter(h => h.route === "verified").length,
    entryAt: first(entries, h => wanted.has(keyOf(h))),
    originalAt: (originals.findIndex(k => wanted.has(k)) + 1) || null,
    objectAt: first([...objects.values()], h => wanted.has(keyOf(h))), firstAt: met.length ? Math.min(...met) : null,
    complete10: c.gap ? null : found === ranks.length, coverage10: c.gap ? null : found / ranks.length,
    ranks, distractions: c.distractors.map(r => first(evidence, h => meets(h, r))), returned: entries.length + evidence.length,
  };
}

export const reasons = {
  access: "原问题或依据已不可读", revision: "依据修订变化，待核实", history: "缺少对应时点的冻结副本",
  scope: "冻结范围或身份不符", process: "只留存的过程记录须单独查找", timeout: "检索超时",
  partial: "部分通道未完成", error: "检索出错", missing: "缺少核实过的必要依据", changed: "评测期间材料或权限发生变化",
};
export type Reason = keyof typeof reasons;
export type Outcome = { revision: string; ms: number; result: Scores | null; reason?: Reason; stages?: string[] };
const pass3 = (s: Scores) => s.objectAt !== null && s.objectAt <= 3;

function eligible(rows: readonly Outcome[]) {
  return rows.flatMap(r => r.result && r.result.complete10 !== null ? [{ ...r, result: r.result }] : []);
}
export function totals(rows: readonly Outcome[]) {
  const valid = eligible(rows);
  return {
    tested: valid.length, skipped: rows.filter(r => !r.result).length,
    negative: rows.filter(r => r.result?.complete10 === null).length,
    distracted10: rows.filter(r => r.result?.distractions.some(n => n !== null && n <= 10)).length,
    objects3: valid.filter(r => pass3(r.result)).length, complete10: valid.filter(r => r.result.complete10).length,
    empty: valid.filter(r => !r.result.returned).length,
    coverage10: valid.length ? valid.reduce((n, r) => n + r.result.coverage10!, 0) / valid.length : null,
    p95Ms: valid.map(r => r.ms).sort((a, b) => a - b)[Math.ceil(valid.length * 0.95) - 1] ?? null,
  };
}

/** A missing, revoked, relabelled or negative example cannot earn an improvement. */
export function compare(rows: readonly Outcome[], base: readonly Outcome[]) {
  const old = new Map(eligible(base).map(r => [r.revision, r.result]));
  const pairs = eligible(rows).flatMap(r => {
    const before = old.get(r.revision);
    return before ? [{ id: r.revision, before, after: r.result }] : [];
  });
  const metric = (f: (s: Scores) => boolean) => ({
    gains: pairs.filter(p => !f(p.before) && f(p.after)).map(p => p.id),
    losses: pairs.filter(p => f(p.before) && !f(p.after)).map(p => p.id),
    difference: pairs.length ? bootstrap(pairs.map(p => Number(f(p.after)) - Number(f(p.before)))) : null,
  });
  return {
    paired: pairs.length, objects3: metric(pass3), complete10: metric(s => !!s.complete10),
    coverage10: pairs.length ? bootstrap(pairs.map(p => p.after.coverage10! - p.before.coverage10!)) : null,
  };
}
