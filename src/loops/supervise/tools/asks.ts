import { z } from "zod";
import { def } from "../../../kernel/tools/registry.ts";
import { fieldsSchema, viewSchema, checkFields, checkView, FIELD_TYPES } from "../../../kernel/asks/ui-blocks.ts";
import { findUser, accessibleSpaces } from "../../../core/users.ts";
import { one, all } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { checkBrief } from "../brief.ts";
import { getRun } from "../../../kernel/agent/run/runs.ts";
import { requireReply } from "../../../kernel/runs/reply-tools.ts";
import { createWorkerAsk } from "../supervisor-code.ts";
import { askOption, ASK_WAIT_MAX, fillPages, fillImages, toOptions } from "../../../kernel/tools/display.ts";

export function registerAskUserTool() {
  def({
    name: "ask_user",
    description:
      "问本人（这次运行服务的人）一个问题：缺了它就没法往下做、你自己查不到、也不该替本人决定的事（选哪个方案、给不给权限、某个事实只有本人知道）。本人在飞书卡片、网页上点选项、填表或直接在对话里回复都算回答。要问的不止一件事时用 fields 做成一张表一次问完（文字、多行、数字、单选、多选、1–5 打分、日期、日期时间、开关、从几个方案卡片里选一个 pick、逐条处理的 checklist；可标必填，show_if 按别的字段决定显示）；view 放答题时要看的内容（表格、图表、指标、方案对比、时间线、Markdown）。有 fields 时不给 options。会先等 wait_seconds 秒；没等到就返回提问 id，可以先做不依赖答案的部分，再用 wait_answer 接着等（每次最多 50 秒，可以多次）；结束这一轮也没关系，回答会作为新消息回到这个会话。能自己查实或按常理决定的不要问；问本人一件事时一句话问清，给出选项时把你推荐的放第一个。",
    schema: z.object({
      question: z.string().describe("问题本身，带上做决定需要的背景（一两句）；问别人（to）时对方没看过这个会话，背景要交代清楚事情从哪来、查到了什么；有 fields 时是这张表的标题和说明"),
      options: z.array(askOption).max(6).optional().describe("可选的回答（按钮），推荐的放第一个；有 fields 时不用"),
      allow_text: z.boolean().optional().describe("是否允许本人另写回答（默认允许；有 fields 时是表单下面的补充说明）"),
      fields: fieldsSchema.optional().describe("要本人填的字段，一次问完几件事；只有一件事时不用"),
      view: viewSchema.optional().describe("答题时要看的内容，放在问题和字段之间；数据要来自工具查到的记录"),
      submit_label: z.string().max(20).optional().describe("提交按钮上的字（有 fields 时，默认“提交”）"),
      to: z.string().max(80).optional().describe("问别人（omem 的用户 id 或名字），只在本人自己的对话里、本人让你去问时用；对方要能看这个会话所在的空间。问题只发给对方，回答回到这里。对方没看过这个会话，第一段用一句话提问，再用空行分开两段。**现在** 写事情从哪来、谁提的、什么现象、已查实什么。**问题** 写卡在哪、为何请对方定。两段都必填"),
      wait_seconds: z.number().int().min(0).max(ASK_WAIT_MAX).optional().describe(`先等多久（默认 40，最多 ${ASK_WAIT_MAX}；表单填得慢，可以给 0 直接结束这一轮）`),
    }),
    brief: {
      fields: `要本人一次填好几件事的表，每个字段写 id、label、type：${FIELD_TYPES}。各自怎么写先看 omem_help("ask_user")；只有一件事时不用`,
      view: `答题时要看的内容（表格、图表、指标、方案对比、时间线、文字），放在问题和字段之间，写法和 show 的 components 一样`,
    },
    handler: async (ctx, a) => {
      if (ctx.shadow) return "（对比运行）不向本人提问，按你认为最合理的选择继续。";
      if ((await findUser(ctx.app, ctx.userId))?.role === "observer") {
        const ownChat = ctx.runId && await one(ctx.app.db, `select 1 from runs r join conversations c
        on c.id=coalesce(json_extract(r.input,'$.conversationId'),json_extract(r.input,'$.threadId'))
        where r.id=? and r.kind='ask' and c.user_id=? and r.user_id=c.user_id`, ctx.runId, ctx.userId);
        if (!ownChat || a.to) throw new HttpError(403, "只能在自己的对话中追问");
      }
      const me = ctx.userId;
      let target = me;
      let context: Record<string, unknown> | undefined;
      if (a.to) {
        // Asking someone else: only in a turn of the person's own conversation, of someone who can see its space.
        const { conversationOfRun } = await import("../../../kernel/asks/asks.ts");
        const conversationId = await conversationOfRun(ctx.app, ctx.runId);
        const conv = conversationId ? await one<{ user_id: string; space_id: string }>(ctx.app.db, "select user_id, space_id from conversations where id = ?", conversationId) : undefined;
        if (!conv || conv.user_id !== me || !ctx.runId || (await getRun(ctx.app, ctx.runId)).kind !== "ask") throw new HttpError(400, "只有在本人自己的对话里、回答本人的这一轮才能去问别人");
        const { listUsers } = await import("../../../core/users.ts");
        const who = await findUser(ctx.app, a.to) ?? (await listUsers(ctx.app)).find((u) => u.name === a.to!.trim()) ?? null;
        if (!who || who.disabledAt || who.status !== "active") throw new HttpError(400, `没有这个人：${a.to}（写 omem 用户的 id 或名字）`);
        if (who.id === me) throw new HttpError(400, "to 是本人自己：不用写 to");
        const spaces = await accessibleSpaces(ctx.app, who.id);
        if (spaces && !spaces.includes(conv.space_id)) throw new HttpError(403, `${who.name} 看不到这个会话所在的空间，不能问 ta`);
        target = who.id;
        context = { askedBy: me, toName: who.name };
      }
      checkBrief(a.question, "问题", { askingOthers: !!a.to });
      if (a.fields?.length && a.options?.length) throw new HttpError(400, "有 fields 时不给 options：选项写成一个 choice 字段");
      if (a.fields) checkFields(a.fields);
      if (a.view) {
        checkView(a.view);
        await fillPages(ctx, a.view);
        await fillImages(ctx, a.view);
        if (a.fields?.length && a.view.some((c) => c.type === "page")) throw new HttpError(400, "交互页和 fields 不能放在同一个提问里：要么让页面用 omem.submit 交回选择，要么用表单");
      }
      const { cancelAsk, createAsk, describeAnswer, waitForAnswer } = await import("../../../kernel/asks/asks.ts");
      const replies = a.to ? [] : await requireReply(ctx.app, ctx.runId);
      // A form asked again in the same run (a retried turn, a corrected form) replaces the one not yet filled in.
      if (a.fields?.length && ctx.runId) for (const old of await all<{ id: string }>(ctx.app.db, "select id from asks where run_id = ? and status = 'pending' and kind = 'question' and json_extract(ui, '$.fields') is not null", ctx.runId)) await cancelAsk(ctx.app, old.id);
      const ui = a.fields || a.view ? { ...(a.fields ? { fields: a.fields } : {}), ...(a.view ? { view: a.view } : {}), ...(a.submit_label ? { submitLabel: a.submit_label } : {}) } : null;
      const choices = toOptions(a.options);
      const planned = choices.some(o => "operations" in o && o.operations);
      if (planned && (a.to || ui)) throw new HttpError(400, "操作选项只能向本人单独提问，不混用表单、视图或指定其他人");
      const askQuestion = !planned && !a.to && ctx.role !== "supervisor" ? createWorkerAsk : createAsk;
      const ask = await askQuestion(ctx.app, planned
        ? await (await import("../../../kernel/asks/actions/options.ts")).operationQuestion(ctx, choices, a.question)
        : { runId: ctx.runId, userId: target, kind: "question", question: a.question, options: choices, allowText: a.allow_text ?? true, ui, ...(context ? { context } : {}) });
      for (const claim of replies) await claim.finish();
      if (ask.toName === "助手" && !a.to) {
        const got = await waitForAnswer(ctx.app, ask.id, (a.wait_seconds ?? 40) * 1000);
        return got.status === "pending" ? `已交给助手跟进（${ask.id}）。可以先做别的部分，再用 wait_answer 等回答。` : describeAnswer(got);
      }
      if (context) {
        const got = await waitForAnswer(ctx.app, ask.id, (a.wait_seconds ?? 0) * 1000);
        return got.status === "pending" ? `已去问 ${context.toName}（${ask.id}），问题只发给了 ta。告诉本人你去问了谁、问了什么；ta 回答后会作为新消息回到这个会话。` : describeAnswer(got);
      }
      const got = await waitForAnswer(ctx.app, ask.id, (a.wait_seconds ?? (planned ? 0 : 40)) * 1000);
      if (planned && got.status === "pending") return `已发操作确认卡（${ask.id}），本人选定后宿主执行，不要重复调用。`;
      return got.status === "pending"
        ? `已问本人（${ask.id}），还没回答。可以先做不依赖答案的部分，再 wait_answer(ask_id="${ask.id}") 接着等；这一轮结束时还没答，回答会作为新消息回到这个会话。问题和背景本人在提问卡片上看得到：这一轮的回答不要再写一遍，只写卡片上没有的（先做了什么、查到的新情况）；没有就一句话。`
        : describeAnswer(got);
    },
  });
}
