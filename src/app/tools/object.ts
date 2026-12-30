import { privateItemTurn } from "../../context/items/commitments/access.ts";
import { z } from "zod";
import { markCarried } from "../../kernel/base/diagnostics/injection-uses.ts";
import { readersFor } from "../../kernel/identity/run-subjects.ts";
import { readObjects } from "../../kernel/modules/context-reads.ts";
import { missingObject, type ObjectQuery } from "../../kernel/modules/context-objects.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { visibleRefText } from "../../context/sources/tools/resolve.ts";
import { recordSearchOpen } from "../../context/search/search-log.ts";
import { spacesFor } from "../../kernel/tools/turn.ts";
import { HttpError } from "../../core/util.ts";

export const selection = z.strictObject({
  fields: z.array(z.string().min(1).max(48)).min(1).max(16).optional(),
  key: z.string().trim().min(1).max(180).optional(),
  revision: z.string().min(1).max(128).optional(),
  effectiveAt: z.iso.datetime({ offset: true }).optional(),
  knownAt: z.iso.datetime({ offset: true }).optional(),
});
export const itemSelection = selection.extend({ kind: z.enum(["items", "flows"]) });

async function show(ctx: ToolContext, tool: "read_source" | "read_item", spaces: string[] | null, query: ObjectQuery) {
  // A replay may replace or redact the original. Never consult the live projection for it.
  if (ctx.view) return JSON.stringify(missingObject("unknown-history"));
  const personal = query.kind === "items" && await privateItemTurn(ctx);
  const [result] = await readObjects({ app: ctx.app, via: { tool }, spaces, readers: readersFor(ctx), personal }, [query]);
  if (tool === "read_source" && !ctx.shadow && result.status === "found") {
    const refs = result.records.filter(r => r.values.some(v => v.value !== undefined)).map(r => r.ref);
    for (const ref of refs) await recordSearchOpen(ctx.app, ctx.runId, ref);
    if (refs.length) await markCarried(ctx.app, ctx.runId, refs);
  }
  // A projection is not a full read of the work file or proof of reading an entire cited range.
  return visibleRefText(ctx, JSON.stringify(result));
}

export async function tableSelection(ctx: ToolContext, source: string, space: string | undefined, pick: z.infer<typeof selection>) {
  const byName = source.startsWith("table:");
  if (byName ? !source.slice(6).trim() || source.length > 512 : !/^(?:src:)?[\w-]+$/.test(source))
    throw new HttpError(400, "按字段读口径请提供 table:完整表名 或 src:材料编号");
  const spaces = space || byName ? await spacesFor(ctx, space) ?? null : ctx.spaces;
  const where = byName ? { name: source.slice(6).trim() } : { ref: "src:" + source.replace(/^src:/, "") };
  return show(ctx, "read_source", spaces, { ...pick, kind: "definitions", where });
}
export function itemFields(ctx: ToolContext, item: string, spaces: string[] | null, pick: z.infer<typeof itemSelection>) {
  return show(ctx, "read_item", spaces, { ...pick, where: { ref: "item:" + item } });
}
