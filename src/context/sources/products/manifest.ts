import { z } from "zod";
import { HttpError } from "../../../core/util.ts";

/** References to a saved work file are meaningful only with the revision actually read. */
const original = z.strictObject({
  source: z.string().regex(/^src:[\w-]+$/).max(160),
  revision: z.string().regex(/^w[0-9a-f]{32}$/),
});
export type Original = z.infer<typeof original>;
/** A link belongs in a checked reference, never in a free-form label. */
const plain = (max: number) => z.string().trim().min(1).max(max).refine(s => !/[\r\n]|(?:src|run|page|mem|item|https?):[\w/-]/i.test(s),
  "问题、范围和批次用一行文字说明，原件请放进引用字段");
const label = plain(80);
const batch = z.discriminatedUnion("state", [
  z.strictObject({ id: label, state: z.literal("done"), file: original.optional(), rows: z.number().int().nonnegative().optional() }),
  z.strictObject({ id: label, state: z.enum(["missing", "failed", "pending"]) }),
]);
const batches = z.array(batch).min(1).max(100);
export const manifestSchema = z.strictObject({
  question: plain(360),
  scope: plain(360),
  as_of: z.union([z.string().date(), z.string().datetime({ offset: true })]),
  definitions: z.array(original).max(20).optional(),
  previous: original.optional(),
  batches,
});
export const productInput = z.discriminatedUnion("mode", [
  manifestSchema.extend({ mode: z.literal("start") }).strict(),
  z.strictObject({ mode: z.enum(["continue", "correct"]), batches }),
]);
export type Manifest = z.infer<typeof manifestSchema>;
export type ProductInput = z.infer<typeof productInput>;

function unique(ids: string[]) {
  if (new Set(ids).size !== ids.length) throw new HttpError(400, "批次编号和口径引用各自不能重复");
}

/** Continue fills missing parts. Corrections are explicit. A new calculation goes to a new file with a link back. */
export function mergeProduct(old: Manifest | null, value: ProductInput, creating: boolean): Manifest {
  const input = productInput.parse(value);
  unique(input.batches.map(b => b.id));
  if (input.mode === "start") {
    if (old || input.previous && !creating) throw new HttpError(409, "已有批次清单。换范围、截止时点或口径时请新建文件，用 previous 指向原报告");
    unique((input.definitions ?? []).map(d => d.source));
    const { mode: _mode, ...body } = input;
    return body;
  }
  if (!old) throw new HttpError(409, "请先核对原报告，用 start 记录全部预期批次");
  const edits = new Map(input.batches.map(b => [b.id, b]));
  if (input.batches.some(b => !old.batches.some(o => o.id === b.id)))
    throw new HttpError(409, "本次包含原计划之外的批次，请核对范围后另存新报告");
  const updated = old.batches.map(b => {
    const update = edits.get(b.id);
    if (!update) return b;
    if (input.mode === "continue" && b.state === "done") throw new HttpError(409, "已完成的批次不能重复补做，更正请用 correct");
    return update;
  });
  return { ...old, batches: updated };
}
