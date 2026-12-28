import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { HttpError } from "../../../core/util.ts";
import { taskTool } from "../../../kernel/tools/turn.ts";
import { canAccessRun } from "../../../kernel/identity/permissions.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { one } from "../../../core/db.ts";
import { modelDisplayName } from "../../../kernel/agent/ai/ai-keys.ts";

export function registerReviewReplyOutcomesTool() {
  def({
    name: "review_reply_outcomes", available: taskTool("outcome-reviewer", "outcome-review"),
    description:
      "交回扫的结论（只给 outcome-reviewer 用）：把这一段要判的回答分成件，一件交一项。每件：title 一句话说这件事（谁要什么）；task 接着做之前那件时写它的 id；answers 这件里的每次回答，label 是 resolved 接受了 / next 在结果上提了下一步（原来要的已经答到）/ supplement 原来要的没答全 / corrected 答错、答非所问、让重查 / taken_over 本人或别人自己做了 / unrelated 之后有话但看不出 / silent 一整天没人就这件事说话，why 写哪句话说明了什么，supplement 和 corrected 写 missing（缺的是什么，40 字内）；outcome 这件 done 做完了 / unfinished 没做完（note 写停在哪）/ handed_over 转给别人了 / unclear 看不出；type 用现有类型的名字，都不合适时写新名字并给 new_type（parent 上一级、description 一句定义）；topics 一到三个短主题；queries 这件里给出了从某个系统查到的数的，每次一条（question 问的是什么，definition 口径：时间段、去重方式、范围，sources 系统、表、看板或链接，result 结果或结果在哪）。可以分几次交，每次回答只交一次。",
    write: true,
    schema: z.object({
      tasks: z.array(z.object({
        task: z.string().max(40).optional(),
        title: z.string().trim().min(2).max(120),
        answers: z.array(z.object({
          run_id: z.string(),
          label: z.enum(["resolved", "next", "supplement", "corrected", "taken_over", "unrelated", "silent"]),
          why: z.string().trim().min(2).max(400),
          missing: z.string().trim().max(80).optional(),
          helped: z.array(z.string()).optional().describe("这次回答清单里帮上忙的，照抄前面的标识，如 mem:<id>、page:<空间>/<路径>、skill:<名>、block:<名>"),
          unused: z.array(z.string()).optional().describe("清单里整段的 block:<名>，看得出没用上的；看不出就不写"),
        })).min(1).max(40),
        outcome: z.enum(["done", "unfinished", "handed_over", "unclear"]),
        note: z.string().trim().max(200).optional(),
        type: z.string().trim().min(2).max(40),
        new_type: z.object({ parent: z.string().trim().max(40).optional(), description: z.string().trim().min(4).max(200) }).optional(),
        topics: z.array(z.string().trim().min(1).max(30)).max(5).optional(),
        queries: z.array(z.object({
          run_id: z.string(),
          question: z.string().trim().min(2).max(200),
          definition: z.string().trim().max(400).optional(),
          sources: z.array(z.string().trim().max(200)).max(8).optional(),
          result: z.string().trim().max(400).optional(),
        })).max(20).optional(),
      })).min(1).max(40),
    }),
    handler: async (ctx, a) => {
      if (ctx.role !== "outcome-reviewer") throw new HttpError(403, "只有 outcome-reviewer 能交回扫的结论");
      if (!ctx.runId) throw new HttpError(400, "review_reply_outcomes 只在回扫回答的运行里用");
      if (!isToolOwner(ctx.userId)) for (const task of a.tasks) {
        const previous = task.task && await one<{ run_id: string }>(ctx.app.db, "select run_id from reply_tasks where id=?", task.task);
        if (previous && await runUser(ctx.app, previous.run_id) !== ctx.userId) throw new HttpError(403, "不能修改另一个人的复盘");
        for (const answer of task.answers) if (await runUser(ctx.app, answer.run_id) !== ctx.userId ||
            !await canAccessRun(ctx.app, ctx.userId, answer.run_id, "runs.operate")) throw new HttpError(403, "只能复盘自己的回答");
      }
      const { submitTasks } = await import("../outcome-review.ts");
      // The model under the name it answers as: an endpoint ID would not say who judged.
      const by = [ctx.agentProfile, await modelDisplayName(ctx.model)].filter(Boolean).join(" · ") || "outcome-reviewer";
      return submitTasks(ctx.app, ctx.runId, by, a.tasks);
    },
  });
}
