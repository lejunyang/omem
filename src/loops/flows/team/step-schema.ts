import { z } from "zod";
import { gateSchema, stageFields } from "../definitions.ts";

/** 改一件事的步骤（steps.ts），一次一处。 */
const by = stageFields.shape.by;
export const stepSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add"), name: stageFields.shape.name, note: stageFields.shape.note, by, gate: gateSchema.optional(), done: z.string().trim().min(1).max(300).optional().describe("confirm 是做完要事项主人点头，或一句话写做到什么算完"), after: z.string().describe("放在哪一段后面，写那一段的 id") }).strict(),
  z.object({ op: z.literal("remove"), stage: z.string() }).strict(),
  z.object({ op: z.literal("by"), stage: z.string(), by }).strict(),
  z.object({ op: z.literal("gate"), stage: z.string(), gate: gateSchema }).strict(),
]);
export type Step = z.infer<typeof stepSchema>;
