import { z } from "zod";
import type { PluginObjectFacts, PluginWorkflow } from "../types.ts";

// 插件交来的流程和事实：只核对形状和长度，内容原样存、原样显示（docs/v2/loops/team-tracking.md 2.1、2.2）。
const line = (max: number) => z.string().trim().min(1).max(max);
const when = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
export const personSchema = z.object({ id: line(500), name: line(200).optional(), email: line(320).optional() });

const workflowSchema = z.object({
  id: line(200), label: line(200),
  stages: z.array(z.object({ id: line(200), label: line(200), group: line(200).optional() })).max(200),
});
const factsSchema = z.object({
  stages: z.array(z.object({ id: line(200), since: when.optional(), owners: z.array(personSchema).max(50).optional(), due: when.optional() })).max(50).optional(),
  people: z.array(personSchema.extend({ role: line(100) })).max(100).optional(),
  dueAt: when.optional(), releaseAt: when.optional(),
  blockers: z.array(z.object({ reason: line(500), waitingOn: line(200).optional(), since: when.optional() })).max(50).optional(),
  chats: z.array(z.object({ id: line(200), name: line(200).optional() })).max(50).optional(),
  links: z.array(z.object({ kind: line(200), key: line(4000), title: line(1000).optional(), url: z.httpUrl().max(4096).optional() })).max(100).optional(),
});

function checked<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new Error(`对象的 ${what} 格式不对：${issue.path.join(".")} ${issue.message}`);
}
export const parseFacts = (value: unknown): PluginObjectFacts => checked(factsSchema, value ?? {}, "facts");
export const parseWorkflow = (value: unknown): PluginWorkflow => checked(workflowSchema, value, "workflow");
