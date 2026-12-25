import { z } from "zod";

export const loginResult = z.object({ user: z.string().trim().min(1).max(200), expiresAt: z.number().finite().positive().optional() }).strict();
export const refreshResult = loginResult.omit({ user: true });
// `expiresAt: null`: no expiry worth showing (the tool renews a short-lived token itself); left out keeps the one known.
export const checkResult = refreshResult.extend({ state: z.enum(["ok", "expired", "missing"]), user: z.string().trim().min(1).max(200).optional(),
  expiresAt: z.number().finite().positive().nullable().optional() });

export const verdictSchema = z.object({
  action: z.enum(["allow", "approve", "deny", "log"]), title: z.string().max(300).optional(),
  reason: z.string().max(1000).optional(), approver: z.enum(["caller", "owner"]).optional(), key: z.string().min(1).max(1024).optional(),
  askEffect: z.boolean().optional(),
  remember: z.object({ setting: z.string().min(1).max(64), value: z.string().min(1).max(300).regex(/^\S+$/), label: z.string().min(1).max(40).optional() }).strict().optional(),
}).strict().nullable();

export const outcomeVerdictSchema = z.object({
  reason: z.enum(["denied", "expired", "unauthenticated", "failed", "ok"]),
  applyUrl: z.string().max(2000).optional(), resource: z.string().min(1).max(1024).optional(), why: z.string().max(400).optional(),
  credential: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional(),
}).strip().nullable();

const promptSchema = z.object({
  label: z.string().trim().min(1).max(80), hint: z.string().max(500).optional(), placeholder: z.string().max(120).optional(),
  secret: z.boolean().optional(),
  choices: z.array(z.object({ value: z.string().min(1).max(64), label: z.string().trim().min(1).max(60), hint: z.string().max(200).optional() }).strict())
    .min(1).max(8).refine(c => new Set(c.map(o => o.value)).size === c.length, "选项的值不能重复").optional(),
});
export const stepSchema = z.object({ url: z.httpUrl().max(2000).optional(), code: z.string().max(64).optional(), text: z.string().max(4000).optional(),
  expiresInSec: z.number().int().positive().max(86400).optional(), input: promptSchema.optional() }).refine(s => s.url || s.text || s.input, "登录的一步至少要有链接、文字或输入");
