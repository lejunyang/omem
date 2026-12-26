import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { visibleRefBatch } from "./resolve.ts";

/** Check nested tool output as a single batch before any field is clipped or paged. */
export async function visibleRefFields(ctx: ToolContext, fields: unknown, refs: string[] = []) {
  const shared = readersFor(ctx).length > 1;
  const texts: string[] = [];
  function collect(value: unknown) {
    if (typeof value === "string") texts.push(value);
    else if (value && typeof value === "object") for (const v of Object.values(value)) collect(v);
  }
  if (shared) collect(fields);
  const visible = await visibleRefBatch(ctx, texts, refs);
  // Visit individual strings, preserving JSON boundaries and the keys used by the tool.
  function clean<T>(value: T): T {
    if (!shared) return value;
    if (typeof value === "string") return visible.text(value) as T;
    if (Array.isArray(value)) return value.map(clean) as T;
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)])) as T;
    return value;
  }
  return { ...visible, clean };
}
