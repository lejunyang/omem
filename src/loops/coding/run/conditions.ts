import { z } from "zod";

/** What a delegation has to meet, one by one, with who wants it (delegate_code `conditions`). */
export const conditionSchema = z.object({
  text: z.string().trim().min(1).max(500).describe("要做到什么，写成能检查的一句"),
  said: z.string().trim().min(1).max(500).optional().describe("本人说过的那句原话，照抄；宿主在这个会话里核对"),
  ref: z.string().trim().min(1).max(500).optional().describe("材料里的依据：src:<材料id>#L起-L止、文档或工单的链接，或任务书的条目原文"),
});
export type Condition = z.infer<typeof conditionSchema>;

/**
 * The conditions as part of the task text, which the coder, the checks before and after coding, review-lead, later
 * rounds and the run page all read. What nobody but the assistant asked for stands apart: a reader who takes it for
 * the owner's builds layers and checks for it, and reviews hold the change to it.
 */
export function conditionsText(conditions: Condition[], theirs: (quote: string) => boolean) {
  const asked = conditions.filter((c) => c.said || c.ref), added = conditions.filter((c) => !c.said && !c.ref);
  const basis = (c: Condition) => [
    c.said ? `${theirs(c.said) ? "本人说的" : "助手记的本人原话，这个会话的消息里没找到"}：“${c.said}”` : "",
    c.ref ? `依据：${c.ref}` : "",
  ].filter(Boolean).join("；");
  return [
    asked.length ? `## 要做到的条件\n\n${asked.map((c) => `- ${c.text}（${basis(c)}）`).join("\n")}` : "",
    added.length ? `## 助手补充的条件\n\n本人没说过，材料里也没有，是助手觉得该有的。顺手能满足就满足；要为它多加一层结构、多改一个模块、多写一套校验或兜底的，先不做，在说明里写哪条没做、为什么。没做到不算没实现需求，评审觉得不该有的可以提出来去掉。\n\n${added.map((c) => `- ${c.text}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}
