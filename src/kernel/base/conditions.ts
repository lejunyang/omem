/**
 * The condition language shared by rules (loops/rules/conditions.ts) and request tiers
 * (context/items/tracking): `all` / `any` / `not` over leaves of `{ field, op, value }`.
 * Each user brings its own fields and says where their values come from.
 */
export const OPS = ["equals", "contains", "startsWith", "endsWith", "matches", "in", "is", "gte", "lte"] as const;
export type Op = (typeof OPS)[number];
export type LeafOf<F> = { field: F; op: Op; value: string | boolean | string[] };
export type ConditionOf<F> = LeafOf<F> | { all: ConditionOf<F>[] } | { any: ConditionOf<F>[] } | { not: ConditionOf<F> };

/** `undefined`: cannot tell (a value nobody knows), which stays unknown through negation. */
export async function truthOf<F>(c: ConditionOf<F>, leaf: (leaf: LeafOf<F>) => Promise<boolean | undefined>): Promise<boolean | undefined> {
  if ("all" in c || "any" in c) {
    const all = "all" in c;
    let unknown = false;
    for (const x of all ? c.all : c.any) {
      const value = await truthOf(x, leaf);
      if (value === undefined) unknown = true;
      else if (value !== all) return value;
    }
    return unknown ? undefined : all;
  }
  if ("not" in c) {
    const value = await truthOf(c.not, leaf);
    return value === undefined ? undefined : !value;
  }
  return leaf(c);
}

const norm = (s: string) => s.toLowerCase();

export function leafMatches(leaf: Pick<LeafOf<unknown>, "op" | "value">, raw: unknown): boolean {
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
