import { z } from "zod";

export const cardOperation = z.object({
  tool: z.string().trim().min(1),
  args: z.record(z.string(), z.unknown()),
}).strict();
export const operations = z.array(cardOperation).min(1).max(5).optional().describe(
  "已查清的写操作，按执行顺序列出完整的工具名和参数。发卡前逐条预查，选中只批准卡上列出的这一次，不再交给 AI 猜。不能与 then、send 或 message 混用。缺参数先查，查不清就只提调查步骤。");
export type CardOperation = z.infer<typeof cardOperation>;
