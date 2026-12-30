import { operations } from "../../kernel/asks/actions/schema.ts";
import { z } from "zod";
import { def, moduleDef } from "../../kernel/tools/registry.ts";
import { getRun, setRunOutput, addRunEvent } from "../../kernel/agent/run/runs.ts";
import { HttpError } from "../../core/util.ts";

export function registerStayQuietTool() {
  def({
    name: "stay_quiet",
    description:
      "这一轮没有要告诉本人或群里的：宿主不发这一轮的回答，思考过程也不留。只用于没人等你回答的一轮（唤醒、盯群的一批消息、规则触发、交办交回的修改项、后台整理），比如查过没有变化、这批消息不用管、结论已经用 lark_send 发过；有人问你、@ 你的一轮不能用，直接回答。调用后用一句很短的话结束这一轮（不会发出去），不用再写回答。",
    schema: z.object({
      reason: z.string().trim().min(1).max(300).describe("一句话：最后的判断和为什么这一轮不用说话"),
      state: z.enum(["resolved", "nothing-new", "unresolved"]).default("nothing-new").describe("resolved 已解决或恢复；nothing-new 没有新情况（默认）；unresolved 已确认问题仍在，需有人继续跟"),
    }),
    handler: async (ctx, a) => {
      const { mayStayQuiet } = await import("../../loops/chat/quiet.ts");
      const r = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      if (!r || !await mayStayQuiet(ctx.app, r)) throw new HttpError(409, "这一轮在回答别人的消息，不能不回：直接写回答。");
      await setRunOutput(ctx.app, r.id, { stayQuiet: a.reason, stayQuietState: a.state });
      // A 关注's batch looked at and left: a case of its own (channels/watch-trial.ts).
      const trial = await import("../../loops/intake/watch-trial.ts");
      const listening = await trial.contextOfRun(ctx.app, r.id);
      if (listening) await trial.noteQuiet(ctx.app, listening, r.id, ((r.input as { messageIds?: string[] }).messageIds ?? []), a.reason.trim());
      await addRunEvent(ctx.app, r.id, "status", { text: `这一轮不发回答：${a.reason.trim()}` });
      // A final message left empty fails on some providers ("empty stream"): a few words close the turn; they are not posted.
      return "好，这一轮不发回答。用一句很短的话（比如“已结束”）结束这一轮，不要留空：这句话不会发出去。";
    },
  });
}

export function registerIntakeTools() {
  def({
    name: "first_look_outcome",
    description:
      "交“帮你回复”的结果（只给 first-look 用）。answered：材料和预查已经够答完，text 写结论，evidence 写依据；escalate：答不完要深查，text 只写已经查实的（没有就留空，宿主不发第一条，等深查的结论），next 写还要查什么；owner：要本人拍板或本人亲自动手，text 写要本人定或做的事；quiet：不用回也不用告诉本人（确认、寒暄、通知、例行提醒、已经有人答了），text 一句写为什么，宿主不发。text 是给人看的几行，宿主按设置发出去。",
    schema: z.object({
      outcome: z.enum(["answered", "escalate", "owner", "quiet"]),
      text: z.string().trim().max(1500).default("").describe("第一行给提问的人一句结论（四十字以内），必要时另起最多三条以 - 开头的短要点，只写怎么办、找谁、去哪看。owner 第一行写要本人定或做的事，要点写可选做法和倾向。escalate 只写已经查实的，没有就留空，不写“我继续核”“有结果回你”这类许诺。原因链路、历史背景、排查过程和引用放 evidence"),
      evidence: z.string().trim().max(1000).optional().describe("依据：预查或原文引用、原因链路、历史背景、排查过程"),
      next: z.string().trim().max(600).optional().describe("escalate：接下来要查什么"),
      point: z.string().trim().max(40).optional().describe("任务是“有人找本人”时：提醒标题里的一句话要点（对方要本人做什么，或结论），不带对方名字、引用和链接"),
      options: z.array(z.object({
        label: z.string().trim().min(1).max(20).describe("按钮上的字，如“现在加”“先不加”"),
        operations, then: z.string().trim().max(300).optional().describe("本人选了以后助手接着做什么；不用再做就不写"),
      })).max(4).optional().describe("owner 且任务是“有人找本人”时：给本人选的两到四个做法，推荐的放第一个，会做成卡片按钮"),
    }),
    handler: async (ctx, a) => {
      const r = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      if (!r || r.kind !== "first-look") throw new HttpError(409, "只有“帮你回复”的运行用这个工具交结果");
      if (!a.text && a.outcome !== "escalate") throw new HttpError(400, "text 不能空：只有 escalate 在还没查实任何东西时可以留空");
      if (a.options?.some(o => o.operations)) {
        if (a.outcome !== "owner" || !r.input.mention || a.options.length < 2) throw new HttpError(400, "只有要本人决定的提醒能带操作，请至少给两个选项");
        await (await import("../../loops/mentions/decide.ts")).reviewMention(ctx.app, r.id, r.input.mention as import("../../loops/mentions/channel.ts").MentionInfo, a.options);
      }
      await setRunOutput(ctx.app, r.id, { firstLook: { outcome: a.outcome, text: a.text, ...(a.evidence ? { evidence: a.evidence } : {}), ...(a.next ? { next: a.next } : {}), ...(a.point ? { point: a.point } : {}), ...(a.outcome === "owner" && a.options?.length ? { options: a.options } : {}) } });
      return "已交。用一句很短的话结束这一轮。";
    },
  });

  moduleDef("intake")({
    name: "listen_triage",
    description:
      "交关注分诊的结果（只给 listen-triage 用）：一个群在几个人的关注里时，这一批消息每个关注要不要处理、哪几条是它的。每个关注一条；宿主只在 handle 为 true 的关注里开一轮处理，其余的记下跳过的原因。",
    schema: z.object({
      results: z.array(z.object({
        context: z.string().trim().min(1).max(80).describe("关注的 id（任务里 ### 后面那个）"),
        handle: z.boolean().describe("这一批里有没有它该接的"),
        messages: z.array(z.string().trim().min(1).max(120)).max(100).optional().describe("handle 为 true 时：是它的那几条消息的 id（方括号里的）；全是它的可以不写"),
        reason: z.string().trim().min(1).max(300).describe("一句话：为什么接，或为什么不用接"),
      })).min(1).max(30),
    }),
    handler: async (ctx, a) => {
      const r = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      if (!r || r.kind !== "listen-triage") throw new HttpError(409, "只有关注分诊的运行用这个工具交结果");
      const known = new Set((r.input.contexts as string[] | undefined) ?? []);
      const unknown = a.results.filter((x) => !known.has(x.context)).map((x) => x.context);
      if (unknown.length) throw new HttpError(400, `这些不是这一批的关注：${unknown.join("、")}；用任务里列出的关注 id`);
      await setRunOutput(ctx.app, r.id, { triage: a.results });
      return "已交。用一句很短的话结束这一轮。";
    },
  });
}
