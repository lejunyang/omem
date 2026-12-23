/** Conditions people save as data (rules, archive rules, capture rules), evaluated by the host: one leaf compared, and all / any / not over leaves. */
export const OPS = ["equals", "contains", "startsWith", "endsWith", "matches", "in", "is", "gte", "lte"] as const;
export type Op = (typeof OPS)[number];
type LeafValue = { op: Op; value: string | boolean | string[] };

const norm = (s: string) => s.toLowerCase();

export function leafMatches(leaf: LeafValue, raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (leaf.op === "is") return Boolean(raw) === (leaf.value === true || leaf.value === "true");
  if (leaf.op === "gte" || leaf.op === "lte") {
    const n = Number(raw);
    const w = Number(Array.isArray(leaf.value) ? leaf.value[0] : leaf.value);
    if (!Number.isFinite(n) || !Number.isFinite(w)) return false;
    return leaf.op === "gte" ? n >= w : n <= w;
  }
  const values = Array.isArray(raw) ? raw.map(String) : [String(raw)];
  const want = Array.isArray(leaf.value) ? leaf.value.map(String) : [String(leaf.value)];
  const any = (f: (v: string, w: string) => boolean) => values.some((v) => want.some((w) => f(norm(v), norm(w))));
  switch (leaf.op) {
    case "equals":
    case "in":
      return any((v, w) => v === w);
    case "contains":
      return any((v, w) => v.includes(w));
    case "startsWith":
      return any((v, w) => v.startsWith(w));
    case "endsWith":
      return any((v, w) => v.endsWith(w));
    case "matches":
      return values.some((v) => want.some((w) => safeRegex(w)?.test(v) ?? false));
  }
  return false;
}

function safeRegex(p: string) {
  try {
    return new RegExp(p, "i");
  } catch {
    return null;
  }
}

export type ConditionTree<F> = ({ field: F } & LeafValue) | { all: ConditionTree<F>[] } | { any: ConditionTree<F>[] } | { not: ConditionTree<F> };
/** Whether a condition holds: undefined when it turns on something `read` does not know (undefined or null). */
export function conditionHolds<F extends string>(c: ConditionTree<F>, read: (field: F) => unknown): boolean | undefined {
  if ("all" in c || "any" in c) {
    const values = ("all" in c ? c.all : c.any).map((x) => conditionHolds(x, read));
    if ("all" in c) return values.includes(false) ? false : values.includes(undefined) ? undefined : true;
    return values.includes(true) ? true : values.includes(undefined) ? undefined : false;
  }
  if ("not" in c) {
    const value = conditionHolds(c.not, read);
    return value === undefined ? undefined : !value;
  }
  const value = read(c.field);
  return value === undefined || value === null ? undefined : leafMatches(c, value);
}
