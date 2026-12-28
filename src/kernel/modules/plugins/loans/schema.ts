import { z } from "zod";

const key = z.string().max(80).regex(/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/);
const line = z.string().trim().min(1).max(256).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u);
export const loanCapabilities = z.array(z.strictObject({
  id: key, label: line,
})).min(1).max(128).refine(items => new Set(items.map(c => c.id)).size === items.length, "借用权限点不能重名");
const requirement = z.strictObject({ capability: key, resources: z.array(line).min(1).max(128).optional() });
export const loanRequirements = z.array(requirement).min(1).max(64);
const values = z.array(line).max(128);
const subject = line.regex(/^(members|guests|(role|user|guest|spaceRole):.+)$/);
const rule = z.strictObject({
  subject, space: line.optional(),
  target: line.regex(/^(\*|(command|tool|cap):.+)$/),
  match: z.enum(["all", "keyword", "resource"]),
  values: values.default([]), group: line.optional(),
  action: z.enum(["allow", "approve", "deny"]),
}).refine(r => r.subject.startsWith("spaceRole:") === !!r.space, "空间角色需要指定空间")
  .refine(r => (r.match === "all") === (!r.values.length && !r.group), "按关键词或资源匹配时需要填写内容或选择分组");
export const loanPolicy = z.strictObject({
  fallback: z.enum(["allow", "deny"]),
  groups: z.array(z.strictObject({ name: line, values: values.min(1) })).max(64),
  rules: z.array(rule).max(256),
}).superRefine((policy, ctx) => {
  const groups = new Map(policy.groups.map(g => [g.name, g.values]));
  if (groups.size !== policy.groups.length) ctx.addIssue({ code: "custom", message: "分组不能重名" });
  for (const [index, r] of policy.rules.entries()) {
    const fail = (message: string) => ctx.addIssue({ code: "custom", path: ["rules", index], message });
    if (r.group && !groups.has(r.group)) fail("找不到所选分组");
    if (r.match === "resource" && [...r.values, ...groups.get(r.group ?? "") ?? []].some(v => v.includes("*") && !/^[^*]+\.\*$/.test(v)))
      fail("资源只允许末尾的 .* 通配");
  }
});
export type LoanCapability = z.infer<typeof loanCapabilities>[number];
export type LoanRequirement = z.infer<typeof loanRequirements>[number];
export type LoanPolicy = z.infer<typeof loanPolicy>;
export const loanPreview = z.strictObject({
  policy: loanPolicy, user: line.optional(), guest: line.optional(), space: line.optional(),
  target: line.regex(/^(command|tool):.+$/), text: z.string().max(100_000),
  requires: z.array(requirement.extend({ capability: z.union([key, z.literal("")]) })).min(1).max(64).optional(),
}).refine(v => !!v.user !== !!v.guest, "选择一位成员或访客档案");
