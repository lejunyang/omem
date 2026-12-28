import { z } from "zod";
import { retryTime } from "./stages/retry.ts";

const stepText = (max: number) => z.string().trim().min(1).max(max);
export const stageChoicesSchema = z.array(z.object({ label: z.string().trim().min(1).max(16).describe("按钮上的字，16 字以内，如“按推荐改并写表”"), detail: z.string().trim().max(200).optional().describe("一行说这个做法具体做什么"), recommended: z.boolean().optional().describe("推荐的那个标 true，最多一个") })).min(1).max(4).optional();
export const stageLinksSchema = z.array(z.object({ label: z.string().trim().min(1).max(80).describe("一句话说是什么，如“埋点核对表”"), url: z.string().trim().max(2000).describe("http(s) 地址") })).max(10).optional().describe("要本人打开的产物：表格、文档、预览页。传了就替换这一段之前交的链接，传空数组清掉");
export const reconcileResultSchema = z.object({ item: z.string(), summary: stepText(1000), steps: z.array(z.object({
  kind: z.enum(["external", "assistant", "owner"]),
  stage: z.string(), action: stepText(400), person: stepText(80).optional(), draft: stepText(1500).optional(), chat: stepText(100).optional(),
  retry_at: z.string().max(40).regex(retryTime).refine(value => Number.isFinite(Date.parse(value))).optional(),
  choices: stageChoicesSchema, links: stageLinksSchema,
  why_owner: stepText(400).optional(), evidence: z.array(stepText(250)).max(20).optional(),
}).refine(s => s.kind === "owner" ? !!s.why_owner && !s.retry_at && (!!s.draft === !!s.person) && (!s.chat || !!s.draft)
  : !s.choices && !s.links && !s.person && !s.draft && !s.chat && !s.why_owner && (s.kind === "external") === !!s.retry_at,
"等外部恢复填 retry_at；只有本人能做填 why_owner；要本人找别人可补 person、draft、关联群 chat")).max(5).optional(),
  finish: z.object({ reason: stepText(1000), evidence: z.array(stepText(250)).min(1).max(50), close_item: z.boolean().optional() }).optional(),
}).refine(a => !a.finish || !a.steps?.length, "收口和下一步不能一起交");
