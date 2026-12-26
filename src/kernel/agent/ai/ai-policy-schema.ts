import { z } from "zod";
import { classIds, runClasses, type RunClass } from "../run/run-classes.ts";
import { categoryRoutes, isBuiltinClass } from "./categories.ts";

export const builtinClassSchema = z.enum(classIds);
export const classSchema = z.union([builtinClassSchema, z.string().regex(/^custom-[a-z0-9][a-z0-9_-]{0,47}$/) as z.ZodType<`custom-${string}`, `custom-${string}`>]);
const refs = z.array(z.string().trim().min(1)).max(100);
export const specAiSchema = z.object({ use: refs.optional(), deny: refs.optional(), strict: z.boolean().optional() }).strict();
export const classPolicySchema = specAiSchema.extend({
  use: refs.default([]), deny: refs.default([]), strict: z.boolean().default(false),
  order: z.enum(["choose", "fixed"]).default("choose"),
  /** Members' runs of this class try the AIs in `use` on the owner's logins first, whatever `agents.accounts` says of the backend, then the owner's order for members. */
  lend: z.boolean().optional(),
  /** Only a member's own login can be used outside the category. Global and profile rules still apply. */
  memberOwn: z.boolean().optional(),
  said: z.array(z.object({ text: z.string().min(1), at: z.string().min(1) })).default([]),
});
const meta = z.object({ name: z.string().trim().min(1).max(40), description: z.string().trim().max(300).default("") }).strict();
export const policySchema = z.object({
  deny: refs.default([]), classes: z.partialRecord(classSchema, classPolicySchema).default({}),
  categories: z.partialRecord(classSchema, meta).optional(),
  assign: z.record(z.string(), classSchema).optional(),
}).strict().superRefine((policy, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: "custom", message });
  const custom = Object.keys(policy.categories ?? {}).filter(id => !isBuiltinClass(id)) as RunClass[];
  if (custom.length > 64) fail("自定义任务类别最多 64 个");
  const names = new Set<string>();
  for (const id of [...classIds, ...custom]) {
    const name = (policy.categories?.[id]?.name ?? (isBuiltinClass(id) ? runClasses[id].name : "")).toLowerCase();
    if (names.has(name)) fail("任务类别名称重复：" + name);
    names.add(name);
  }
  for (const id of [...Object.keys(policy.classes), ...Object.values(policy.assign ?? {})]) {
    if (!isBuiltinClass(id) && !custom.includes(id as RunClass)) fail("找不到任务类别：" + id);
  }
  for (const key of Object.keys(policy.assign ?? {})) {
    if (!categoryRoutes.some(r => r.id === key)) fail("不认识的任务来源：" + key);
  }
  for (const rule of Object.values(policy.classes)) {
    if (rule?.lend && rule.memberOwn) fail("成员优先用自己的登录和先用你的账号只能选一个");
  }
});
export type Policy = z.infer<typeof policySchema>;
const groupItemFields = {
  hours: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
  note: z.string().max(2000).optional(),
  /** `ok`: only while this account's plan quota is known and not under pressure (quota.ts quotaPressure); unknown counts as no. */
  quota: z.enum(["ok"]).optional(),
};
const groupItem = z.object({
  profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional(), ...groupItemFields,
}).strict();
const writtenItem = z.object({ ai: z.string().min(1), ...groupItemFields }).strict().transform(({ ai, ...fields }): z.input<typeof groupItem> => {
  const [profile, model, effort] = ai.split("·").map(word => word.trim());
  return { ...fields, profile, model, effort };
}).pipe(groupItem);
export const groupsSchema = z.array(z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/), name: z.string().trim().min(1),
  items: z.array(z.union([groupItem, writtenItem])).max(100),
  /** Items equally usable now go to the one with the most free room, not always the first (several backends of one standing). */
  spread: z.boolean().optional(),
}).strict()).max(100);
export type AiGroup = z.infer<typeof groupsSchema>[number];
export const builtinGroups = { strong: "强", standard: "标准", cheap: "省" } as const;
export const emptyGroups = (): AiGroup[] => Object.entries(builtinGroups).map(([id, name]) => ({ id, name, items: [] }));
