import { z } from "zod";

/**
 * 需求分级的清单形状（docs/v2/loops/team-tracking.md 3.1）。插件声明的和团队改过的用同一份核对；
 * 团队那份的级别还能写固定条件（context/items/tracking/schema.ts）。
 */
export const tierShape = {
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "编号只能用小写字母、数字和连字符，以字母开头"),
  label: z.string().trim().min(1).max(40),
  /** 什么样的需求算这一级，决策模型按它选。 */
  hint: z.string().trim().min(1).max(500),
  flow: z.string().trim().min(1).max(100),
  split: z.enum(["none", "stages", "line"]),
  /** 替他建哪些单：对象类型；插件清单里不带前缀的是它自己的。 */
  create: z.array(z.string().regex(/^([a-z][a-z0-9-]*:)?[a-z][a-z0-9-]*$/, "要写对象类型")).max(10),
  confirm: z.enum(["requester", "owner", "both"]),
  follow: z.enum(["light", "normal", "full"]),
};

/** 两级到六级，编号在一份清单里唯一。 */
export const tierListOf = <T extends z.ZodType<{ id: string }>>(tier: T) => z.array(tier).min(2, "至少两级").max(6, "最多六级").superRefine((tiers, ctx) => {
  tiers.forEach((t, i) => {
    if (tiers.findIndex((x) => x.id === t.id) !== i) ctx.addIssue({ code: "custom", path: [i, "id"], message: `编号「${t.id}」重复` });
  });
});

export const pluginTierList = z.strictObject({
  id: z.string(),
  label: z.string().trim().min(1).max(60),
  tiers: tierListOf(z.strictObject(tierShape)),
});
