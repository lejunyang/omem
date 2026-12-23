import { z } from "zod";
import { condition } from "../signals/schema.ts";

// 里程碑的形状（docs/v2/loops/team-tracking.md 4.2）。条件是对下面事项的要求，写法和提醒标准的固定条件是同一套。
export const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "日期写成 2026-12-30 这样");
/** 哪几件，或者哪一级的全部，要到哪：`when` 空着是要做完，写了的满足或做完都算到了。 */
const need = z.strictObject({
  who: z.union([z.strictObject({ items: z.array(z.string().min(1).max(200)).min(1).max(200) }), z.strictObject({ tier: z.string().min(1).max(200) })]),
  when: condition.nullable(),
});
export type Need = z.infer<typeof need>;
export const milestoneInput = z.strictObject({ name: z.string().trim().min(1, "里程碑要有名字").max(60), due: daySchema.nullable(), needs: z.array(need).min(1, "写清要哪几件做到哪").max(20) });
