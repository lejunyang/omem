import { operations } from "../../../kernel/asks/actions/schema.ts";
import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { taskInput } from "../../../kernel/tools/turn.ts";
import { mentionStop } from "../subject.ts";
import type { Tool } from "../../../kernel/tools/registry.ts";

const def = moduleDef("mentions");
const handling: NonNullable<Tool["available"]> = async (app, userId, turn) =>
  !!(await taskInput(app, userId, turn?.runId))?.mention && !await mentionStop(app, turn?.runId);

export function registerMentionTools() {
  def({
    name: "reply_to_asker", available: handling,
    description:
      "只在处理“有人找你”的运行里可用：回复这次找本人的那个人（目标固定，不能换）。按本人的设置：变成本人一键发送的草稿卡片，或在本人允许“自动”时直接发出（怎么发由消息所在的渠道决定，任务里写着；飞书：群里机器人在对方那条消息的话题里回复，私聊按设置拉三人群回复或以本人身份带署名回复）。只写要发给对方的话；一次处理只回一次。",
    write: true,
    schema: z.object({ text: z.string().min(1).max(4000).describe("发给对方的回复，用本人这边的口吻，短，带对方要的结论、数字或链接") }),
    handler: async (ctx, a) => (await import("../mentions.ts")).replyToAsker(ctx.app, ctx.runId, a.text),
  });

  def({
    name: "mention_result", available: handling,
    description:
      "只在处理“有人找你”的运行里可用：把结果交给本人（宿主做成飞书卡片：标题是“谁在哪儿找你：point”，正文是 body，带“打开原消息”）。要本人拍板时带 decide，选项会做成按钮，本人点了你接着做。交出来的就是给本人看的成稿，写法见角色说明“有人找你：交给本人的提醒”。没有要告诉本人的用 stay_quiet，不交这个。",
    schema: z.object({
      point: z.string().trim().min(1).max(40).describe("标题里的一句话要点：结论，或要本人做的事。二十字左右，不带对方名字和群名（宿主会加），不带引用和链接"),
      body: z.string().trim().min(1).max(4000).describe("给本人看的成稿：先结论，再用一小段连贯的话讲来龙去脉，引用贴在对应的话后面；不写内部流程，不出现事项 id、运行 id，不放原消息链接"),
      decide: z.object({
        question: z.string().trim().min(1).max(120).describe("要本人定的问题，一句话"),
        options: z.array(z.object({
          label: z.string().trim().min(1).max(20).describe("按钮上的字，如“现在加”“先不加”"),
          operations, then: z.string().trim().max(300).optional().describe("本人选了以后你接着做什么；不用你再做就不写"),
        })).min(2).max(4).describe("两到四个本人会选的做法，推荐的放第一个"),
      }).optional().describe("要本人拍板才能往下走时带上"),
      later: z.boolean().optional().describe("本人不用现在知道、也没有要他做的（一个进展、一句知会）：true，进当天的汇总，不单独推"),
    }),
    handler: async (ctx, a) => (await import("../mentions.ts")).submitMentionResult(ctx.app, ctx.runId, a),
  });
}
