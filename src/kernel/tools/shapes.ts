/** A tool's arguments in a few readable lines instead of their JSON Schema: what a model needs to fill the call. */
type Schema = Record<string, unknown>;
const propsOf = (s: Schema) => (s.properties ?? {}) as Record<string, Schema>;

/** One line per parameter with its type and description, the fields of objects and of lists of objects indented below. */
export function describeParams(schema: Schema, indent = ""): string {
  const required = new Set((schema.required ?? []) as string[]);
  const lines: string[] = [];
  for (const [name, p] of Object.entries(propsOf(schema))) {
    const s = unwrap(p);
    const desc = (p.description ?? s.description ?? "") as string;
    const item = s.type === "array" ? unwrap((s.items ?? {}) as Schema) : s;
    const kinds = item.properties ? [] : describeKinds(item, indent + "  ");
    lines.push(`${indent}- ${name}（${kinds.length ? "object[]" : typeName(s)}${required.has(name) ? "，必填" : ""}）${desc ? `：${desc}` : ""}`);
    if (item.properties && indent.length < 8) lines.push(describeParams(item, indent + "  "));
    else lines.push(...kinds);
  }
  return lines.join("\n");
}

const VALUES = 60;
/**
 * The arguments on one line the way a call is written: `metric, points: {value, at?}[], action: apply|reject`. `?` when
 * one may be left out, the values it takes when they are few, and what a list of objects holds.
 */
export function signature(schema: Schema): string {
  const required = new Set((schema.required ?? []) as string[]);
  return Object.entries(propsOf(schema)).map(([name, p]) => {
    const s = unwrap(p), list = s.type === "array", of = list ? unwrap((s.items ?? {}) as Schema) : s, values = (of.enum as unknown[] | undefined)?.join("|") ?? "";
    const kind = list && of.properties ? `{${Object.keys(propsOf(of)).map((k) => k + (((of.required ?? []) as string[]).includes(k) ? "" : "?")).join(", ")}}[]`
      : values && values.length <= VALUES ? (list ? `(${values})[]` : values) : list ? `${typeName(of)}[]` : "";
    return `${name}${required.has(name) && !("default" in s) ? "" : "?"}${kind ? `: ${kind}` : ""}`;
  }).join(", ");
}

/** Things of several kinds told apart by their `type` (or `kind`): what all of them have, then one line per kind. Empty for anything else. */
function describeKinds(item: Schema, indent: string): string[] {
  const any = ((item.anyOf ?? item.oneOf) as Schema[] | undefined) ?? [], named = (by: string) => any.filter((k) => propsOf(k)[by]?.const !== undefined);
  const by = named("type").length ? "type" : "kind", kinds = named(by);
  if (kinds.length < 2) return [];
  const same = Object.keys(propsOf(kinds[0])).filter((n) => n !== by && kinds.every((k) => JSON.stringify(propsOf(k)[n]) === JSON.stringify(propsOf(kinds[0])[n])));
  const line = (k: Schema, names: string[]) => names.map((n) => member(k, n)).join("，");
  return [
    ...(same.length ? [`${indent}- 每种都有：${line(kinds[0], same)}`] : []),
    ...kinds.map((k) => {
      const own = Object.keys(propsOf(k)).filter((n) => n !== by && !same.includes(n));
      return `${indent}- ${by}: ${JSON.stringify(propsOf(k)[by].const)}${k.description ? `（${k.description}）` : ""}${own.length ? `：${line(k, own)}` : ""}`;
    }),
  ];
}

/** One field of an object the way a type is written: `items: { title: string, text?: string }[]`; `?` when it may be left out. */
function member(o: Schema, name: string): string {
  const p = propsOf(o)[name], s = unwrap(p), desc = p.description ?? s.description;
  const optional = !((o.required ?? []) as string[]).includes(name) || "default" in p;
  return `${name}${optional ? "?" : ""}: ${inlineType(s)}${desc ? `（${desc}）` : ""}`;
}

function inlineType(s0: Schema): string {
  const s = unwrap(s0);
  if (s.type === "array") {
    const of = inlineType((s.items ?? {}) as Schema);
    return of.includes(" | ") && !of.startsWith("{") ? `(${of})[]` : `${of}[]`;
  }
  if (s.properties) return `{ ${Object.keys(propsOf(s)).map((n) => member(s, n)).join(", ")} }`;
  return typeName(s);
}

function unwrap(s: Schema): Schema {
  const alt = (s.anyOf ?? s.oneOf) as Schema[] | undefined;
  if (alt) {
    const real = alt.filter((a) => a.type !== "null");
    if (real.length === 1) return { ...unwrap(real[0]), description: s.description ?? real[0].description };
  }
  return s;
}

function typeName(s: Schema): string {
  if (s.enum) return (s.enum as unknown[]).map((v) => JSON.stringify(v)).join(" | ");
  if (s.const !== undefined) return JSON.stringify(s.const);
  const alt = (s.anyOf ?? s.oneOf) as Schema[] | undefined;
  if (alt) return [...new Set(alt.map((a) => typeName(unwrap(a))))].join(" | ");
  if (s.type === "array") return `${typeName(unwrap((s.items ?? {}) as Schema))}[]`;
  return Array.isArray(s.type) ? s.type.join(" | ") : ((s.type as string) ?? "任意");
}
