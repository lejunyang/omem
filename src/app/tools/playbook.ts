import { z } from "zod";
import { moduleDef } from "../../kernel/tools/registry.ts";
import { taskTool } from "../../kernel/tools/turn.ts";
import { changeWords } from "../../loops/improve/behavior-changes.ts";

export function registerSubmitPlaybookTool() {
  moduleDef("intake")({
    name: "submit_playbook", available: taskTool("listen-coach", "listen-coach"),
    description:
      "交一个「关注」整理好的经验（只给 listen-coach 用）：按场景写，每个场景写什么时候算、要不要回、查什么、怎么回、回完怎么跟、别怎样，列出依据的案例 id；整份替换旧的经验。说明本身该改时在 brief 里交完整的新说明。改说明、把要回的改成不回这类会让提醒变少的，宿主放在提议页等本人决定，其余直接生效。",
    write: true,
    schema: z.object({
      change_effect: changeWords.change_effect,
      change_reason: changeWords.change_reason,
      scenes: z
        .array(
          z.object({
            name: z.string().trim().min(2).max(40).describe("场景名，按对方要什么起，例如“用户报页面打不开”"),
            when: z.string().trim().min(2).max(400).describe("什么样的消息算这个场景，和相近的场景怎么区分"),
            reply: z.enum(["yes", "no", "depends"]).describe("要不要回；depends 时在 when 或 answer 里写清看什么定"),
            check: z.string().trim().max(600).optional().describe("回之前查什么：哪个技能、哪类日志或代码、哪份文档，查到什么程度算有结论"),
            answer: z.string().trim().max(600).optional().describe("怎么回：长短、口吻、先结论还是先依据、给不给链接、@ 谁"),
            follow: z.string().trim().max(400).optional().describe("回完要不要跟、跟到哪算完：一般回完就结，还是要等谁处理完再核对一次、等多久回查；从“跟过的问题”里看出来"),
            avoid: z.string().trim().max(300).optional().describe("本人明确不想要的做法"),
            cases: z.array(z.string()).max(20).optional().describe("依据的案例 id（rs…）"),
          }),
        )
        .min(1)
        .max(15),
      case_scenes: z.array(z.object({ case: z.string(), scene: z.string() })).max(200).optional().describe("其余认得出场景的案例"),
      brief: z.object({ handle: z.array(z.string().trim().min(1).max(200)).min(1).max(12), skip: z.array(z.string().trim().min(1).max(200)).max(12), valid: z.string().trim().min(2).max(600) }).optional(),
      notes: z.string().max(1000).optional().describe("写在经验开头的一两句总体观察"),
    }),
    handler: async (ctx, a) => (await import("../../loops/intake/listen-coach.ts")).submitPlaybook(ctx.app, ctx.runId, a, ctx.actor),
  });
}
