import { z } from "zod";
import { all, one } from "../../../../core/db.ts";
import { HttpError, json } from "../../../../core/util.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { memberIn } from "../identity/chat-access.ts";
import { audit, can, isOwner } from "../../../../kernel/identity/permissions.ts";
import { beneficiaryFor } from "../../../../kernel/identity/run-subjects.ts";
import { held } from "../../../../kernel/tools/approval.ts";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import { liveMessage } from "../messages/chat-actions.ts";
import { larkClientFor, larkErrorText } from "../messages/lark-send.ts";
import { larkConfig } from "../module/config.ts";
import { larkGuard } from "./delivery.ts";

const tool = "lark_chat_manage";

export function registerLarkChatManageTool() {
  moduleDef("lark")({
    name: tool,
    description: "用当前机器人管理飞书群。rename 只改群名，pin 或 unpin 只操作该群指定消息。普通群先私聊请发起人批准，能核实是这个机器人建的群可直接执行。chat_id 省略时用当前群。",
    write: true,
    schema: z.object({
      action: z.enum(["rename", "pin", "unpin"]),
      chat_id: z.string().regex(/^oc_[\w-]+$/).max(200).optional(),
      message_id: z.string().regex(/^om_[\w-]+$/).max(200).optional(),
      name: z.string().trim().min(1).max(60).optional(),
      reason: z.string().trim().min(1).max(300),
    }),
    handler: async (ctx, a) => {
      const { app, userId, runId } = ctx;
      const rename = a.action === "rename";
      const actor = beneficiaryFor(ctx);
      const permission = rename ? "lark.rename" : "lark.pin";
      if (!await can(app, userId, permission) || (actor !== userId && !await can(app, actor, permission)))
        throw new HttpError(403, rename ? "没有修改群名的权限" : "没有 Pin 和取消 Pin 的权限");
      if (rename ? !a.name || a.message_id : !a.message_id || a.name) throw new HttpError(400, "改群名只填 name，Pin 或取消 Pin 只填 message_id");
      const chat = await larkGuard(ctx, { chat_id: a.chat_id });
      if (!chat || !/^oc_[\w-]+$/.test(chat)) throw new HttpError(400, "请指定飞书群 chat_id");
      const bot = ctx.larkBot || "main";
      const cfg = larkConfig(app);
      const appId = bot === "main" ? cfg.appId : cfg.bots.find(b => b.id === bot && b.enabled)?.appId;
      if (!cfg.enabled || !appId) throw new HttpError(400, "飞书机器人未启用");
      if (!await isOwner(app, actor) && !(await memberIn(chat, await larkOpenIdOf(app, actor, appId), bot)))
        throw new HttpError(403, "无法确认你是这个群的成员");
      const client = larkClientFor(bot);
      const group = await client.im.chat.get({ path: { chat_id: chat } });
      if (group?.code !== 0 || !["group", "topic"].includes(group.data?.chat_mode)) throw new HttpError(400, "机器人无法确认目标群");
      if (a.message_id && !(await liveMessage(bot, chat, a.message_id))) throw new HttpError(400, "无法确认这条有效消息在目标群里");
      // Neither the current group owner nor the bot's administrator role identifies the creator.
      const created = (await all<{ detail: string }>(app.db, "select detail from audit_events where action = 'lark.chat-create' and target = ?", chat))
        .some(row => {
          const d = json<{ appId?: string; result?: unknown; error?: string }>(row.detail, {});
          return d.appId === appId && !!d.result && !d.error;
        });
      const approved = !!ctx.approved && ctx.approvedBy === userId;
      if (approved && (ctx as { chatManageAppId?: string }).chatManageAppId !== appId)
        throw new HttpError(403, "申请审批的机器人已变更，请重新申请");
      const operation = rename ? `把群名改成「${a.name}」` : `${a.action === "pin" ? "Pin" : "取消 Pin"} 消息 ${a.message_id}`;
      const args = { ...a, chat_id: chat };
      if (!approved && (!created || ctx.larkDraft)) {
        const pending = await one<{ id: string }>(app.db, "select id from asks where user_id = ? and tool = ? and status = 'pending' and args = ? limit 1", userId, tool, JSON.stringify(args));
        if (pending) return `这次群操作已在等批准（${pending.id}），用 wait_answer 等结果。`;
        const question = `让机器人在「${group.data.name || chat}」${operation}？\n\n群 ID：${chat}\n原因：${a.reason}`;
        const r = await held(ctx, tool, args, question, { chatManageAppId: appId });
        if (r.isError) throw new HttpError(403, r.text);
        return r.text;
      }
      const detail = { ...args, appId, approved, created, runId, actor };
      try {
        const result = rename ? await client.im.chat.update({ path: { chat_id: chat }, data: { name: a.name } })
          : a.action === "pin" ? await client.im.pin.create({ data: { message_id: a.message_id } })
          : await client.im.pin.delete({ path: { message_id: a.message_id } });
        if (result?.code !== 0) throw new Error(result?.msg || "飞书没有确认操作成功");
      } catch (e) {
        const error = larkErrorText(e);
        await audit(app, userId, "lark.chat-manage", chat, { ...detail, error });
        throw new HttpError(502, `群操作失败，请检查机器人权限和群设置。\n${error}`);
      }
      await audit(app, userId, "lark.chat-manage", chat, detail);
      return `已在「${group.data.name || chat}」${operation}。`;
    },
  });
}
