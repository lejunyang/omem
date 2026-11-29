import { z } from "zod";

const people = z.array(z.string().trim().min(1).max(200)).min(1).max(20);
export const escalationSchema = z.object({
  id: z.string().trim().min(1).max(80), scene: z.string().trim().min(1).max(500),
  reason: z.enum(["permission", "login", "manual"]), role: z.string().trim().min(1).max(80),
  steps: z.array(z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("command"), text: z.string().trim().min(1).max(1000) }),
    z.object({ kind: z.literal("invite"), people }), z.object({ kind: z.literal("mention"), people }),
  ])).min(1).max(8), waitMinutes: z.number().int().min(1).max(1440),
});
export const escalationsSchema = z.array(escalationSchema).max(20).refine(a => new Set(a.map(e => e.id)).size === a.length, "升级场景 id 不能重复");
export type Escalation = z.infer<typeof escalationSchema>;
