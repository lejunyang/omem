import { createHash } from "node:crypto";
import { z } from "zod";
import type { ResolvedInvite } from "../identity/lark-invite.ts";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { OWNER, userName } from "../../../../core/users.ts";
import type { QuickCreate } from "../bot/chat-action.ts";
import { getRun } from "../../../../kernel/agent/runs/read.ts";
import { isOwner, requirePerm } from "../../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { ownTurn } from "../../../../kernel/tools/turn.ts";
import { one, dbTurn } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { asLarkUser, canActOnLark } from "../auth/lark-user.ts";
import { held } from "../../../../kernel/tools/approval.ts";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import { larkConfig } from "../module/config.ts";

const def = moduleDef("lark");

/** One `lark_invite` call: at most this many groups and members in all, so the approval card shows every one. */
export const INVITE_MAX_CHATS = 20;

export const INVITE_MAX_MEMBERS = 200;

type InviteArgs = { invites: { chat_id: string; people?: string[]; bots?: string[] }[]; reason: string; bots_seen_in?: string[] };

/** The approved list as ids, which is what the card shows and what runs after the OK. */
export function normalizedInvites(resolved: ResolvedInvite[], reason: string) {
  return { invites: resolved.map((r) => ({ chat_id: r.chatId, ...(r.people.length ? { people: r.people.map((p) => p.openId) } : {}), ...(r.bots.length ? { bots: r.bots.map((b) => b.appId) } : {}) })), reason };
}

/**
 * Whoever is talking to the bot in a group asks, this turn, for people to be added to that same group:
 * the bot adds them, no card (anyone there sees who joined, and the group's own rule on who may add
 * members still applies to the bot). Returns null when that is not the case; with what the bot could
 * not add, the rest goes on to the owner's card as before.
 */
export async function inviteHere(ctx: ToolContext, resolved: ResolvedInvite[]): Promise<{ text: string; rest: ResolvedInvite[] } | string | null> {
  const chat = await runGroupChat(ctx);
  if (!chat || !await ownTurn(ctx)) return null;
  if (!resolved.every((r) => r.chatId === chat && r.people.length && !r.bots.length)) return null;
  const inv = await import("../identity/lark-invite.ts");
  const outcomes = await inv.runInvites(ctx.app, resolved, { runId: ctx.runId, bot: ctx.larkBot, ownerIdentity: false, requestedBy: ctx.userId });
  const done = inv.describeOutcomes(outcomes.map((o) => ({ ...o, left: [] })));
  const rest = resolved.map((r, i) => ({ ...r, people: r.people.filter((p) => outcomes[i].leftOpenIds.includes(p.openId)) })).filter((r) => r.people.length);
  if (!rest.length) return `${done}\n（机器人在这个群里直接拉的：在回复里说一声拉了谁。）`;
  return { text: done, rest };
}

/** The Feishu group this run's conversation is in, when the run may post there. */
async function runGroupChat(ctx: ToolContext): Promise<string | null> {
  if (!ctx.runId || ctx.larkChats === undefined) return null;
  const row = await one<{ channel: string; external_id: string | null; settings: string }>(ctx.app.db,
    "select c.channel, c.external_id, c.settings from runs r join conversations c on c.id = json_extract(r.input, '$.conversationId') where r.id = ?", ctx.runId);
  if (!row || !(row.channel === "lark" || row.channel.startsWith("lark:")) || !JSON.parse(row.settings || "{}").group) return null;
  const chat = (row.external_id ?? "").split("#")[0];
  if (!chat.startsWith("oc_") || (ctx.larkChats !== null && !ctx.larkChats.includes(chat))) return null;
  return chat;
}

/** A member (not the owner) asks for people to be added: the owner approves on a card, unless the bot can do it right here. */
export async function memberInvite(ctx: ToolContext, a: InviteArgs) {
  if (ctx.actor !== "agent" || ctx.larkChats === undefined) throw new HttpError(403, "成员请求拉人只在 omem 自己的运行里可用");
  const empty = a.invites.filter((i) => !i.people?.length && !i.bots?.length).map((i) => i.chat_id);
  if (empty.length) throw new HttpError(400, `这些群没有要拉的人或机器人：${empty.join("、")}`);
  const total = a.invites.reduce((n, i) => n + (i.people?.length ?? 0) + (i.bots?.length ?? 0), 0);
  if (total > INVITE_MAX_MEMBERS) throw new HttpError(400, `一次最多拉 ${INVITE_MAX_MEMBERS} 个成员（这次 ${total} 个）：分几次调用`);
  // Groups the member is in themself: the bot acts for them as it does for the owner, with their own
  // Feishu identity and their own OK (docs/v2/kernel/multi-user.md). Groups only the owner is in (“拉我进项目群”)
  // stay the owner's: looked up, approved and added as the owner.
  const inGroups = await memberInGroups(ctx, a.invites.map((i) => i.chat_id));
  const mine = a.invites.filter((_, i) => inGroups[i]);
  if (mine.length === a.invites.length) return asLarkUser(ctx.app, ctx.userId, () => memberInviteAsMember(ctx, a), ctx.runId);
  if (mine.length) throw new HttpError(400, `分两次调用：你在的群（${mine.map((i) => i.chat_id).join("、")}）由你自己批准，其余的群要等本人批准`);
  return asLarkUser(ctx.app, OWNER, () => memberInviteAsOwner(ctx, a), ctx.runId);
}

/** Whether the member is in each chat, by their own Feishu login; false when they have none or it cannot tell. */
async function memberInGroups(ctx: ToolContext, chats: string[]): Promise<boolean[]> {
  if (!await canActOnLark(ctx.app, ctx.userId)) return chats.map(() => false);
  return asLarkUser(ctx.app, ctx.userId, () =>
    Promise.all(chats.map(async (id) => dbTurn(async () => {
      if (!/^oc_[\w-]+$/.test(id)) return false;
      try {
        const m = await (await import("../lark-cli.ts")).larkCli(["api", "GET", `/open-apis/im/v1/chats/${id}/members/is_in_chat`, "--as", "user"], 60_000);
        return (m?.data ?? m)?.is_in_chat === true;
      } catch {
        return false;
      }
    }))), ctx.runId);
}

/**
 * A member's invite into groups they are in, run as them: people looked up in their own directory, the
 * card to them, the bot first and their own identity for the rest. Bots alone, asked for this turn, go
 * straight in as for the owner.
 */
async function memberInviteAsMember(ctx: ToolContext, a: InviteArgs) {
  const inv = await import("../identity/lark-invite.ts");
  const requester = ctx.userId;
  let resolved = await inv.resolveInvites(ctx.app, a.invites, a.bots_seen_in ?? []);
  const hasPeople = resolved.some((r) => r.people.length > 0);
  const direct = (ctx.approved && ctx.approvedBy === requester) || (!hasPeople && !larkConfig(ctx.app).invite.botApproval && await ownTurn(ctx));
  if (direct) {
    const outcomes = await inv.runInvites(ctx.app, resolved, { runId: ctx.runId, approved: !!ctx.approved, bot: ctx.larkBot, requestedBy: requester, as: requester });
    return inv.describeOutcomes(outcomes);
  }
  let prefix = "";
  const here = await inviteHere(ctx, resolved);
  if (typeof here === "string") return here;
  if (here) {
    prefix = `${here.text}\n`;
    resolved = here.rest;
  }
  const normalized = normalizedInvites(resolved, a.reason);
  const pending = await one<{ id: string }>(ctx.app.db, "select id from asks where user_id = ? and tool = 'lark_invite' and status = 'pending' and args = ? order by created_at desc limit 1", requester, JSON.stringify(normalized));
  if (pending) return `${prefix}同样的拉人请求正在等对方批准（${pending.id}），用 wait_answer 等结果，不要重复申请。`;
  const question = inv.inviteQuestion(resolved, a.reason, "");
  if (Buffer.byteLength(question) > 20_000) throw new HttpError(400, "这次的名单太长，审批卡片放不下：分几次调用");
  const r = await held(ctx, "lark_invite", normalized, question);
  if (r.isError) throw new HttpError(403, `${prefix}${r.text}`);
  return `${prefix}${r.text}\n（卡片发给了提出的人自己：这些群 ta 都在，批准后用 ta 的身份拉。）`;
}

async function memberInviteAsOwner(ctx: ToolContext, a: InviteArgs) {
  const inv = await import("../identity/lark-invite.ts");
  let resolved = await inv.resolveInvites(ctx.app, a.invites, a.bots_seen_in ?? []);
  const requester = ctx.userId;
  // Running after the owner's OK (the approval executor marks who answered).
  if (ctx.approved && ctx.approvedBy === OWNER) {
    const outcomes = await inv.runInvites(ctx.app, resolved, { runId: ctx.runId, approved: true, bot: ctx.larkBot, requestedBy: requester });
    return inv.describeOutcomes(outcomes);
  }
  let prefix = "";
  const here = await inviteHere(ctx, resolved);
  if (typeof here === "string") return here;
  if (here) {
    prefix = `${here.text}\n`;
    resolved = here.rest;
  }
  const normalized = normalizedInvites(resolved, a.reason);
  const pending = await one<{ id: string }>(ctx.app.db, "select id from asks where user_id = ? and tool = 'lark_invite' and status = 'pending' and args = ? and json_extract(context, '$.askedBy') = ? order by created_at desc limit 1", OWNER, JSON.stringify(normalized), requester);
  if (pending) return `${prefix}同样的拉人请求正在等本人批准（${pending.id}），用 wait_answer 等结果，不要重复申请。`;
  const question = inv.inviteQuestion(resolved, a.reason, await userName(ctx.app, requester));
  if (Buffer.byteLength(question) > 20_000) throw new HttpError(400, "这次的名单太长，审批卡片放不下：分几次调用");
  const r = await held(ctx, "lark_invite", normalized, question, undefined, undefined, OWNER);
  if (r.isError) throw new HttpError(403, `${prefix}${r.text}`);
  return `${prefix}${r.text}\n（卡片已发给本人；告诉对方在等本人批准，不用让对方自己去找本人。）`;
}

export function registerLarkChatCreateTool() {
  def({
    name: "lark_chat_create",
    description:
      "用 omem 的机器人新建一个飞书群，把指定的人（和机器人）拉进来：要拉的人还没有共同的群、或这件事该单开一个群讨论时用；已有合适的群就用 lark_invite 往里拉。" +
      "群由机器人建，群主是要建群的人（本人或提出的成员），机器人留在群里当管理员，之后可以用 lark_send 在群里发消息、再用 lark_invite 拉人。" +
      "people 每项是 open_id（ou_…）、邮箱或姓名，重名时会列出候选，用 open_id 或邮箱指明，不要猜；不用写要建群的人自己。bots 同 lark_invite（不用写 self）。" +
      "要建群的人这一轮亲口要你建的直接建，否则（规则、唤醒、后台）先发卡片给 ta 批准。message 是建好后机器人在群里发的第一条（为什么拉这个群、要大家做什么），建议写上。" +
      "同一轮重复调用同样的参数不会建第二个群。",
    write: true,
    schema: z.object({
      name: z.string().trim().min(1).max(60).describe("群名，60 字以内"),
      people: z.array(z.string().trim().min(1)).max(49).describe("快捷建群时，当前私聊对方已自动加入，只填其他联系人，可传空数组"),
      bots: z.array(z.string().trim().min(1)).max(4).optional(),
      description: z.string().trim().max(100).optional().describe("群描述，100 字以内"),
      message: z.string().trim().min(1).max(4000).optional().describe("建好后机器人在群里发的第一条（Markdown）"),
      reason: z.string().trim().min(1).max(300).describe("一句话：为什么建这个群（卡片和审计里看得到）"),
    }),
    handler: async (ctx, a) => {
      // Like the other lark_* tools: omem's own runs (an outside agent over `omem mcp` has no Feishu scope), or the person themself.
      if (ctx.actor === "agent" && ctx.larkChats === undefined) throw new HttpError(403, "建群只在 omem 自己的运行里可用");
      const cfg = larkConfig(ctx.app);
      if (!cfg.enabled || !cfg.appId) throw new HttpError(400, "没有配置 omem 的飞书机器人（lark.appId），没法建群");
      const requester = ctx.userId;
      const bot = ctx.larkBot || "main";
      const inv = await import("../identity/lark-invite.ts");
      const quick = ctx.runId && bot === "main" ? (await getRun(ctx.app, ctx.runId)).input.larkQuickCreate as QuickCreate | undefined : undefined;
      const shortcut = quick?.requester === requester;
      if (!shortcut && !a.people.length) throw new HttpError(400, "请指定要加入新群的人");
      const people = shortcut && quick.peer ? [...new Set([quick.peer.openId, ...a.people])] : a.people;
      if (people.length > 49) throw new HttpError(400, "加上私聊对方，最多邀请 49 人");
      const memberApp = shortcut && !await isOwner(ctx.app, requester);
      if (memberApp && people.length) await requirePerm(ctx.app, requester, "connector.use");
      const directoryUser = shortcut ? requester : (await hostAccount(ctx.app)).userId;
      const resolved = await asLarkUser(ctx.app, directoryUser, () =>
        inv.resolveNewChat(ctx.app, { name: a.name, description: a.description, people, bots: a.bots }, requester, bot, memberApp ? "main" : "cli"), ctx.runId);
      if (shortcut) {
        const ids = [resolved.owner, ...resolved.people.map(p => p.ids)];
        if (!ids.every(x => x.userId) && !ids.every(x => x.openId))
          throw new HttpError(400, "机器人暂时无法把名单上的人一次加齐，请核对邮箱和通讯录权限，别先建群");
      }
      const normalized = {
        name: resolved.name,
        ...(resolved.description && { description: resolved.description }),
        people: resolved.people.map((p) => p.openId),
        ...(resolved.bots.length && { bots: resolved.bots.map((b) => b.appId) }),
        ...(a.message && { message: a.message }),
        reason: a.reason,
      };
      if (!await ownTurn(ctx)) {
        const pending = await one<{ id: string }>(ctx.app.db, "select id from asks where user_id = ? and tool = 'lark_chat_create' and status = 'pending' and args = ? order by created_at desc limit 1", requester, JSON.stringify(normalized));
        if (pending) return `同样的建群请求正在等批准（${pending.id}），用 wait_answer 等结果，不要重复申请。`;
        const question = inv.newChatQuestion(resolved, a.reason, a.message);
        if (Buffer.byteLength(question) > 20_000) throw new HttpError(400, "名单太长，审批卡片放不下：减少人数");
        const r = await held(ctx, "lark_chat_create", normalized, question);
        if (r.isError) throw new HttpError(403, r.text);
        return r.text;
      }
      // One group per run for the same request: a retried call gets the same group back from Feishu.
      const uuid = createHash("sha256").update(`${ctx.runId ?? "direct"}:${requester}:${JSON.stringify(normalized)}`).digest("hex").slice(0, 32);
      const o = await inv.createChatAsBot(ctx.app, resolved, { bot, uuid, runId: ctx.runId, approved: !!ctx.approved, requestedBy: requester });
      // This run may now post in the group it made (lark_send, lark_card).
      if (Array.isArray(ctx.larkChats) && !ctx.larkChats.includes(o.chatId)) ctx.larkChats.push(o.chatId);
      let note = "";
      if (a.message) {
        try {
          const { sendLark } = await import("../messages/lark-send.ts");
          await sendLark({ chatId: o.chatId, bot }, { markdown: a.message });
          note = "\n已在群里发了 message。";
        } catch (e) {
          note = `\n群建好了，但第一条消息没发出去（${(e as Error).message}）：用 lark_send(chat_id="${o.chatId}") 再发。`;
        }
      }
      return `${inv.describeNewChat(o)}${note}\n（在回复里告诉${requester === OWNER ? "本人" : "对方"}建了什么群、拉了谁。）`;
    },
  });
}
