import { z } from "zod";
import { HttpError } from "../../../../core/util.ts";
import { one } from "../../../../core/db.ts";
import { OWNER } from "../../../../core/users.ts";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import { ownerAskedThisTurn } from "../../../../kernel/tools/turn.ts";
import { situationOfRun, allowSituationInvite } from "../../../../loops/situations/chat.ts";
import { digest } from "../../../../kernel/agent/commands/operation-policy.ts";
import { INVITE_MAX_CHATS, INVITE_MAX_MEMBERS, memberInvite, inviteHere, normalizedInvites } from "./invites.ts";
import { requireLarkConnection } from "./documents.ts";
import { held } from "../../../../kernel/tools/approval.ts";
import { larkConfig } from "../module/config.ts";

const def = moduleDef("lark");

export function registerLarkInviteTool() {
  def({
    name: "lark_invite",
    description:
      "以本人身份把人或机器人拉进本人所在的飞书群，一批群一次调用。people 每项是本人身份（lark-cli）下的 open_id（ou_…）、邮箱或姓名：重名时会列出候选，用 open_id 或邮箱指明，不要猜。" +
      "bots 每项是 self（omem 自己的机器人）、lark.bots 里的机器人 id、app_id（cli_…）或机器人名字；别的机器人要先在本人的某个群里见过才认得，不认识就传 bots_seen_in（它已经在的群）。" +
      "拉人时机器人在目标群里就由机器人拉，不在或拉不进的用本人身份拉。有人的调用都要本人批准（卡片发给本人，列出每个群和每个人，批准后一次全部执行），只有一处例外：和你说话的人这一轮亲口要你把人拉进你们正在说话的这个群，机器人直接拉，拉不进的再等本人批准。" +
      "成员（不是本人）在对话里要你拉人时也用它：要拉进的群都是 ta 自己在的群时，按 ta 的通讯录认人、卡片发给 ta 自己批准，机器人拉不进的用 ta 的身份拉；只拉认得出的机器人、ta 这一轮亲口要的直接执行。群里有 ta 不在的（比如要拉 ta 自己进本人的群）就等本人批准，不要让成员去找本人；两种群混在一起时分两次调用。只拉认得出的机器人默认直接执行，执行后在回复里告诉对方拉了谁进哪个群。" +
      `一次最多 ${INVITE_MAX_CHATS} 个群、合计 ${INVITE_MAX_MEMBERS} 个成员。`,
    write: true,
    schema: z.object({
      invites: z
        .array(
          z.object({
            chat_id: z.string().describe("群 chat_id（oc_…），用 lark_read 的 im +chat-search 查"),
            people: z.array(z.string().min(1)).max(INVITE_MAX_MEMBERS).optional(),
            bots: z.array(z.string().min(1)).max(15).optional(),
          }),
        )
        .min(1)
        .max(INVITE_MAX_CHATS),
      reason: z.string().trim().min(1).max(300).describe("给本人看的一句：为什么拉"),
      bots_seen_in: z.array(z.string()).max(10).optional().describe("要拉的机器人已经在的群（oc_…），从这些群的成员里认出机器人的名字"),
    }),
    handler: async (ctx, a) => {
      const requester = ctx.userId;
      if (requester !== OWNER) return memberInvite(ctx, a);
      const situationInvite = await allowSituationInvite(ctx.app, ctx.runId, ctx.userId, a);
      if (situationInvite === "bot") {
        if (a.invites[0].bots?.length) throw new HttpError(400, "升级邀请只接受名单中的真人");
        const i = (await situationOfRun(ctx.app, ctx.runId, OWNER))!;
        const targets = await (await import("../../../../loops/situations/escalations.ts")).inviteEscalationPeople(ctx.app, i, a.invites[0].people!, ctx.runId!);
        return `已用机器人邀请${targets.map(p => p.name).join("、")}进这一次的群。`;
      }
      await requireLarkConnection(ctx, "messages");
      const empty = a.invites.filter((i) => !i.people?.length && !i.bots?.length).map((i) => i.chat_id);
      if (empty.length) throw new HttpError(400, `这些群没有要拉的人或机器人：${empty.join("、")}`);
      const total = a.invites.reduce((n, i) => n + (i.people?.length ?? 0) + (i.bots?.length ?? 0), 0);
      if (total > INVITE_MAX_MEMBERS) throw new HttpError(400, `一次最多拉 ${INVITE_MAX_MEMBERS} 个成员（这次 ${total} 个）：分几次调用`);
      const inv = await import("../identity/lark-invite.ts");
      let resolved = await inv.resolveInvites(ctx.app, a.invites, a.bots_seen_in ?? []);
      await allowSituationInvite(ctx.app, ctx.runId, ctx.userId, a);
      const hasPeople = resolved.some((r) => r.people.length > 0);
      const cfg = larkConfig(ctx.app);
      const ownAppId = cfg.appId;
      const onlySelf = !hasPeople && resolved.every((r) => r.bots.every((b) => b.appId === ownAppId));
      const direct =
        ctx.actor === "user" ||
        ctx.approved ||
        (!hasPeople && (!cfg.invite.botApproval || (onlySelf && await ownerAskedThisTurn(ctx))));
      if (!direct) {
        let prefix = "";
        const here = await inviteHere(ctx, resolved);
        if (typeof here === "string") return here;
        if (here) {
          prefix = `${here.text}\n`;
          resolved = here.rest;
        }
        // What the owner approves are ids: the held call runs again on exactly these.
        const normalized = normalizedInvites(resolved, a.reason);
        const pending = await one<{ id: string }>(ctx.app.db, "select id from asks where user_id = ? and tool = 'lark_invite' and status = 'pending' and args = ? order by created_at desc limit 1", ctx.userId, JSON.stringify(normalized));
        if (pending) return `${prefix}同样的拉人请求正在等本人批准（${pending.id}），用 wait_answer 等结果，不要重复申请。`;
        const question = inv.inviteQuestion(resolved, a.reason);
        // The card shows the whole list: well within a Feishu card's size (about 30 KB) and a Markdown block's 20k characters.
        if (Buffer.byteLength(question) > 20_000) throw new HttpError(400, "这次的名单太长，审批卡片放不下：分几次调用");
        // Keep the policy decision for the submitted names and bind the native card to the resolved IDs.
        const grant = ctx.operationGrant;
        const snapshot = grant ? { ...ctx, operationGrant: { ...grant, resolved: { from: a, target: digest(normalized) } } } : ctx;
        const r = await held(snapshot, "lark_invite", normalized, question);
        if (r.isError) throw new HttpError(403, `${prefix}${r.text}`);
        return `${prefix}${r.text}`;
      }
      const outcomes = await inv.runInvites(ctx.app, resolved, { runId: ctx.runId, approved: !!ctx.approved, bot: ctx.larkBot });
      const text = inv.describeOutcomes(outcomes);
      return ctx.approved || ctx.actor === "user" ? text : `${text}\n（没有经过审批：在回复里告诉本人拉了谁进哪个群。）`;
    },
  });
}
