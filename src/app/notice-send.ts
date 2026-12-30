import { extend } from "../kernel/modules/extension-points.ts";
import { decide, operationWho } from "../kernel/agent/commands/operation-policy.ts";
import { HttpError } from "../core/util.ts";
import { draftNoticeSend } from "../context/items/notice-send/plan.ts";

extend("items", "itemNoticeDraft", draftNoticeSend);

// The card approves this one send. Organization rules still govern both operations.
extend("items", "itemNoticeTools", {
  async check(ctx, plan) {
    const { itemStepOperation, contextToolNames } = await import("../agents/tools.ts");
    const args = { chat_id: plan.chat, text: plan.text, mentions: plan.mentions.map(m => m.id) };
    await itemStepOperation(ctx.app, ctx.userId, ctx.spaceId, { tool: "lark_send", args });
    const check = async (name: string, args: Record<string, unknown>, userId: string) => {
      const decision = decide(ctx.app, { kind: "tool", name, args }, await operationWho({ ...ctx, userId }));
      if (!["allow", "log"].includes(decision.action)) throw new HttpError(403, `操作规则要求另行处理 ${name}，不能从提醒卡直接执行`);
    };
    await check("lark_send", args, ctx.userId);
    if (plan.invite) {
      const { loadRole } = await import("../kernel/agent/run/runner.ts");
      const available = await contextToolNames({ ...ctx, tools: new Set(loadRole("assistant", ctx.app).tools) });
      if (!available.has("lark_invite")) throw new HttpError(403, "主助手没有邀请机器人的权限");
      const invite = { invites: [{ chat_id: plan.chat, bots: ["self"] }], reason: "本人确认的事项群提醒" };
      await check("lark_invite", invite, ctx.userId);
      if (plan.invite.user !== ctx.userId) await check("lark_invite", invite, plan.invite.user);
    }
    return args;
  },
  async send(ctx, args) {
    const { callTool } = await import("../agents/tools.ts");
    return callTool({ ...ctx, approved: true, approvedBy: ctx.userId }, "lark_send", args);
  },
});
