import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { taskInput } from "../../../kernel/tools/turn.ts";
import { HttpError } from "../../../core/util.ts";

export function registerMeetingSuggestTool() {
  def({
    name: "meeting_suggest",
    available: async (app, userId, turn) => {
      const input = await taskInput(app, userId, turn?.runId, ["agent", "intake-meeting-check"]);
      return !!(input?.meeting as { suggest?: boolean } | undefined)?.suggest &&
        (isToolOwner(userId) || (turn?.role === "intake-meeting-check" && typeof input?.memberMeeting === "string"));
    },
    description:
      "旁听飞书会议时，把你主动查清楚的一点交给本人（规则打开了“主动查”时才有）：会上提到了什么、你查到了什么和依据、可以发到会里的两三句。成员从材料页发起的查证只记在本次运行。自动旁听由接收人在卡片上决定是否让机器人发到会里。每个点交一次。",
    write: true,
    schema: z.object({
      point: z.string().min(2).max(300).describe("会上提到的问题或疑点，一句话"),
      basis: z.string().min(2).max(1500).describe("查到的内容和依据（代码位置、文档、数据口径和时间、材料引用），给本人看"),
      answer: z.string().min(2).max(400).describe("可以发到会里的两三句（200 字以内，所有参会人都看得到：不写本人的私事和个人记忆）"),
    }),
    handler: async (ctx, a) => {
      const m = ctx.runId ? ((await getRun(ctx.app, ctx.runId)).input.meeting as { id: string; suggest?: boolean } | undefined) : undefined;
      if (!m?.suggest) throw new HttpError(403, "只有打开了“主动查”的会议旁听可以用");
      if (!isToolOwner(ctx.userId)) {
        if (!ctx.runId) throw new HttpError(403, "只能在这次会议查证中交回结果");
        return (await import("../meetings/member.ts")).submitMeetingCheck(ctx.app, ctx.runId, ctx.userId, a);
      }
      const { suggestFinding } = await import("../meeting-answers.ts");
      return suggestFinding(ctx.app, ctx.runId, m.id, a);
    },
  });
}
