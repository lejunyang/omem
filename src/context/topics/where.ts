import { localStamp } from "../../core/util.ts";
import type { FieldValue } from "../../kernel/modules/context-objects.ts";
import { definitionKey } from "../metrics/identity.ts";
import type { Condition, Definition } from "./schema.ts";

function match(c: Condition, f: FieldValue, at: number, zone: string) {
  if (c.op === "missing") return f.state === "empty" || f.state === "unknown";
  if (f.state === "conflict" || f.value === undefined) return false;
  const v = f.value;
  if (c.op === "known") return true;
  if (c.op === "contains") return typeof v === "string" && v.toLocaleLowerCase().includes(String(c.value).toLocaleLowerCase());
  if (c.op === "eq" || c.op === "in") {
    const choices = Array.isArray(c.value) ? c.value : [c.value];
    return choices.some(x => c.field === "definitions.table" || c.field === "definitions.column"
      ? definitionKey(String(x)) === definitionKey(String(v)) : v === x);
  }
  const value = typeof v === "string" ? Date.parse(v) : Number(v);
  if (c.op === "withinDays") {
    const start = typeof v === "string" && v.length === 10 ? Date.parse(localStamp(at, zone).slice(0, 10)) : at;
    return value >= start && value <= start + Number(c.value) * 86400_000;
  }
  const b = typeof c.value === "string" ? Date.parse(c.value) : Number(c.value);
  return c.op === "from" ? value >= b : value <= b;
}

/** Multiple tests on a flow, a commitment or a table column must have the same witness. */
export function satisfies(d: Definition, values: FieldValue[], at: number, zone: string) {
  const tests = d.where ?? [];
  for (const kind of new Set(tests.map(c => c.field.split(".")[0]))) {
    const part = values.filter(v => v.field.startsWith(kind + "."));
    const rules = tests.filter(c => c.field.startsWith(kind + "."));
    const keys = new Set(part.map(v => v.key));
    const ok = [...keys].some(key => rules.every(c => part.some(v => {
      if (v.field !== c.field) return false;
      const keyed = kind === "definitions" && !["definitions.table", "definitions.title", "definitions.alias", "definitions.confirmed"].includes(v.field);
      if (kind !== "records" && (keyed || v.key !== undefined) && v.key !== key) return false;
      return match(c, v, at, zone);
    })));
    if (!ok) return false;
  }
  return true;
}
