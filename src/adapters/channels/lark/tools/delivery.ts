import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { one } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { getRun } from "../../../../kernel/agent/runs/read.ts";
import { findThread } from "../../../../kernel/agent/session/threads.ts";
import { runUser } from "../../../../kernel/identity/run-subjects.ts";
import { isToolOwner } from "../../../../kernel/identity/tools.ts";
import { can } from "../../../../kernel/identity/permissions.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { runLarkChat } from "../../../../kernel/tools/turn.ts";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import type { GuestAsk } from "../bot/lark-guest.ts";

const def = moduleDef("lark");

// ---- Feishu bot messaging ---------------------------------------------------------

export const larkTarget = z.object({
  chat_id: z.string().optional().describe("群或单聊 chat_id（oc_…）；chat_id、reply_to、user_id 都不填时发到本次对话所在的飞书会话"),
  reply_to: z.string().optional().describe("回复某条消息（om_…）。给这一轮的提问补发内容（附件、补充）时不要填，chat_id 也不填：不填就和这轮的回复落在同一处（会话在话题里就进那个话题，否则在群的主消息区）；填了别的消息再加 in_thread，会在那条消息下开一个新话题，提问的人在回复处看不到"),
  in_thread: z.boolean().optional().describe("回复时开话题 / 在话题里回复"),
  user_id: z.string().optional().describe("私聊某人（open_id，ou_…）"),
  mentions: z
    .array(z.string())
    .optional()
    .describe("要 @ 的人或机器人：名字、邮箱、已核实的机器人应用侧 open_id/user_id 或 all。姓名按目标群成员核对；完整列表没有此人则自动跳过并继续发送，在工具回执注明，不用再查邮箱或在群内说明。群内重名、权限或分页错误仍报错。已知机器人侧 ID 不用普通成员列表判缺席。正文的 @名字 会替换成真正的 @，没写则放开头"),
  urgent: z
    .array(z.string())
    .max(10)
    .optional()
    .describe("加急：发出后对这些人做应用内加急（名字或邮箱，同 mentions，须在目标会话里）。默认不加急；只在本人明确要求、或规则写明这种情况要加急时用，且只加急写到的人"),
  only_to: z
    .array(z.string())
    .max(20)
    .optional()
    .describe("只给群里这些人看（名字或邮箱，须是群成员），其他人看不到；会以卡片发出、不能回复在话题里。只在本人明确要求、或规则写明时用"),
});

export type LarkTargetArgs = z.infer<typeof larkTarget>;

/** Which chat a target lands in, and whether this run may post there. */
export async function larkGuard(ctx: ToolContext, t: LarkTargetArgs) {
  const { larkClientFor } = await import("../messages/lark-send.ts");
  const client = larkClientFor(ctx.larkBot);
  let chat = t.chat_id;
  if (t.reply_to) {
    // Where the message is: the bot's own cards and the messages it has seen are recorded here;
    // only others are asked from Feishu (which needs the bot's permission to read messages).
    let actual =
      (await one<{ chat_id: string }>(ctx.app.db, "select chat_id from card_interactions where message_id = ? and chat_id is not null order by created_at desc limit 1", t.reply_to))?.chat_id ??
      (await one<{ chat_id: string }>(ctx.app.db, "select chat_id from lark_messages where message_id = ?", t.reply_to))?.chat_id;
    let why = "";
    if (!actual) {
      const r = await client.im.message.get({ path: { message_id: t.reply_to } }).catch((e: Error) => ((why = e.message), null));
      actual = r?.data?.items?.[0]?.chat_id;
      if (!actual && r && (r as { code?: number }).code) why = `${(r as { code?: number }).code} ${(r as { msg?: string }).msg ?? ""}`;
    }
    if (!actual) throw new HttpError(400, `无法确认消息 ${t.reply_to} 所在的飞书会话${why ? `（飞书：${why.slice(0, 160)}）` : ""}`);
    if (chat && chat !== actual) throw new HttpError(400, "chat_id 与被回复消息所在的飞书会话不一致");
    chat = actual;
  }
  // No target given: the Feishu conversation this run is answering (its chat_id is not in the prompt).
  if (!chat && !t.user_id) chat = await runLarkChat(ctx) ?? undefined;
  const destination = chat ?? t.user_id;
  if (ctx.larkChats === undefined || (ctx.larkChats && !(destination && ctx.larkChats.includes(destination))))
    throw new HttpError(403, `本次任务不能往这个飞书会话发消息${chat ? `（${chat}）` : ""}`);
  return chat ?? null;
}

/** Who an urgent / members-only message reaches, checked against what this run may do. */
export async function larkDelivery(ctx: ToolContext, t: LarkTargetArgs, chat: string | null): Promise<import("../messages/lark-send.ts").Delivery> {
  if (!t.urgent?.length && !t.only_to?.length) return {};
  const allowed = ctx.larkPowers;
  if (t.urgent?.length && !allowed?.urgent) throw new HttpError(403, "这次任务不能加急：只有本人明确要求或规则允许加急时才可以。去掉 urgent 再发");
  if (t.only_to?.length && !allowed?.private) throw new HttpError(403, "这次任务不能发只给部分人看的消息：只有本人明确要求或规则允许时才可以。去掉 only_to 再发");
  if (t.urgent?.length && t.only_to?.length) throw new HttpError(400, "只给部分人看的消息不能加急：二选一");
  if (t.only_to?.length && !chat) throw new HttpError(400, "只给部分人看的消息要发在群里（chat_id 或群里的 reply_to）");
  const { resolveMention } = await import("../identity/lark-people.ts");
  const people = async (list: string[]) => {
    const out = [];
    for (const who of list) {
      const p = await resolveMention(ctx.app, who, chat);
      if ("all" in p) throw new HttpError(400, "加急和只给部分人看都要写具体的人，不能用 all");
      out.push({ name: p.name, id: p.userId });
    }
    return out;
  };
  return t.urgent?.length ? { urgent: await people(t.urgent) } : { onlyTo: await people(t.only_to!) };
}

export const deliveryNote = (d: import("../messages/lark-send.ts").Delivery) =>
  d.onlyTo?.length ? `（只给 ${d.onlyTo.map((p) => p.name).join("、")} 看）` : d.urgent?.length ? `（加急 ${d.urgent.map((p) => p.name).join("、")}）` : "";

export function registerLarkReactTool() {
  def({
    name: "lark_react",
    available: inMemberGroup,
    description: "给一条飞书消息加表情回应（表示收到/处理中/完成）。常用：OnIt（处理中）、DONE、OK、THUMBSUP、Get、CheckMark、CrossMark。",
    write: true,
    schema: z.object({ message_id: z.string(), emoji: z.string().optional() }),
    handler: async (ctx, a) => {
      await larkGuard(await currentGroupScope(ctx), { reply_to: a.message_id });
      if (ctx.larkDraft) return "草稿模式下不加表情。";
      const { reactLark } = await import("../messages/lark-send.ts");
      await reactLark(a.message_id, a.emoji ?? "OnIt", ctx.larkBot);
      return "已加表情";
    },
  });
}

const cardField = z.union([
  z.object({ type: z.literal("input"), name: z.string(), label: z.string().optional(), placeholder: z.string().optional(), required: z.boolean().optional(), multiline: z.boolean().optional(), default: z.string().optional() }),
  z.object({ type: z.enum(["select", "multi_select"]), name: z.string(), label: z.string().optional(), placeholder: z.string().optional(), options: z.array(z.object({ text: z.string(), value: z.string() })), required: z.boolean().optional(), default: z.string().optional() }),
  z.object({ type: z.enum(["person", "multi_person", "date", "datetime"]), name: z.string(), label: z.string().optional(), placeholder: z.string().optional(), required: z.boolean().optional() }),
  z.object({ type: z.literal("checkbox"), name: z.string(), label: z.string(), checked: z.boolean().optional() }),
]);

export const cardBlock = z.union([
  z.object({ markdown: z.string() }),
  z.object({ fields: z.array(z.object({ label: z.string(), value: z.string() })) }),
  z.object({ buttons: z.array(z.object({ text: z.string(), value: z.string().optional(), style: z.enum(["primary", "danger", "default"]).optional(), url: z.string().optional(), confirm: z.string().optional() })) }),
  z.object({ form: z.object({ name: z.string().optional(), fields: z.array(cardField), submit: z.string().optional(), cancel: z.string().optional() }) }),
  z.object({ note: z.string() }),
  z.object({ hr: z.literal(true) }),
]);

const approvalCall = z.object({
  command: z.string().trim().min(1).max(200).describe("程序名，和执行时敲的一样（例如 sample-cli），不带路径"),
  args: z.array(z.string().max(100_000)).max(10_000).describe("参数，逐个原样列出；执行时必须一字不差（JSON 参数连空格和键的顺序都要一样）"),
  cwd: z.string().trim().max(4000).optional().describe("执行时所在的目录（pwd）；不写就不限目录。由脚本执行、或唤醒后可能换了目录时不写"),
});

/** A shared thread belongs to its creator, but each turn belongs to its sender. */
async function memberGroup(app: App, userId: string, runId: string | null | undefined) {
  if (!runId || await runUser(app, runId) !== userId) return null;
  const { conversationId, threadId } = (await getRun(app, runId)).input;
  const id = conversationId ?? threadId;
  const thread = typeof id === "string" ? await findThread(app, id) : null;
  if (!thread || thread.status !== "active" || thread.settings.group !== true ||
      !(thread.channel === "lark" || thread.channel.startsWith("lark:"))) return null;
  return thread.key?.split("#")[0] || null;
}

export async function inMemberGroup(app: App, userId: string, turn?: Pick<ToolContext, "role" | "runId">) {
  return !turn || isToolOwner(userId) || !!await memberGroup(app, userId, turn.runId);
}

export async function currentGroupScope(ctx: ToolContext): Promise<ToolContext> {
  return isToolOwner(ctx.userId) ? ctx : requireCurrentGroup(ctx);
}

async function requireCurrentGroup(ctx: ToolContext): Promise<ToolContext> {
  const group = await memberGroup(ctx.app, ctx.userId, ctx.runId);
  if (!group || !ctx.larkChats?.includes(group) || ctx.role === "guest" || ctx.role === "gatekeeper")
    throw new HttpError(403, "成员只能在本次对话所在的飞书群操作");
  return { ...ctx, larkChats: [group] };
}

/** A member's ordinary bot post stays in the active group. Watches and rules can only
 * draft their own replies, even if the member may send in a normal conversation. */
export async function memberPostScope(ctx: ToolContext, target: LarkTargetArgs, card: boolean) {
  if (isToolOwner(ctx.userId)) return ctx;
  if (target.user_id !== undefined || !ctx.runId || await runUser(ctx.app, ctx.runId) !== ctx.userId)
    throw new HttpError(403, "本次操作只允许在原群发送");
  if (!card && ctx.larkDraft && ctx.larkChats?.length) {
    const job = await getRun(ctx.app, ctx.runId);
    const rule = job.input.rule as { own?: boolean } | undefined;
    const reply = job.input.ownReply as { chatId: string; messageId: string } | undefined;
    if (rule?.own && reply && ctx.larkChats.includes(reply.chatId) && (!target.reply_to || target.reply_to === reply.messageId))
      return { ...ctx, larkChats: [reply.chatId], larkPowers: undefined };
    if (await extensions("watchContexts")[0]?.ownWatchRun(ctx.app, ctx.userId, ctx.runId))
      return { ...ctx, larkPowers: undefined };
  }
  const current = await currentGroupScope(ctx);
  return { ...current, larkPowers: {
    urgent: !!target.urgent?.length && await can(ctx.app, ctx.userId, "lark.urgent"),
    private: !!target.only_to?.length && await can(ctx.app, ctx.userId, "lark.private"),
  } };
}

export function registerRequestCommandApprovalTool() {
  def({
    name: "request_command_approval",
    available: inMemberGroup,
    description:
      "受命令规则保护的写操作可以先请业务群里的人批准。成员和代访客处理请求的主助手只能在当前飞书群或其中的话题发起。宿主逐条核对规则，发出带说明和命令原文的审批卡片，只有 approvers 里的人点了才算。不要自己用 lark_card 做审批卡片。" +
      "一件事要执行几条写命令（例如脚本先后改两次状态）时，用 commands 一次列全（最多 5 条，按执行顺序），一张卡片一次批准；之后由你直接执行或由脚本执行都行，每条只放行一次，没列上的命令不算。先用脚本的预演模式打印出它会执行的确切参数，照抄进来。" +
      "代访客申请时，批准后单独唤醒助手执行。其他群申请在批准或拒绝后唤醒。批准人就是这些命令要用的身份时直接执行；批准人是别的成员、他在 omem 里有这类命令的登录时，命令用他的登录执行，不再找本人；他没有登录时，每条命令执行时还要本人再批一次（卡片上会写他已经批准）。" +
      "不需要审批的命令不上卡片（回执会说），都不需要就不发；规则不允许的会报错。",
    write: true,
    schema: z.object({
      commands: z.array(approvalCall).min(1).max(5).optional().describe("要批准的命令，按执行顺序；只有一条时也可以改用 command / args / cwd"),
      follow_up: z.object({
        after_minutes: z.number().int().min(1).max(10080),
        summary: z.string().trim().min(1).max(400),
        commands: z.array(approvalCall).min(1).max(4),
      }).optional().describe("同一任务到期后才执行的命令。填间隔分钟、复核条件和确切命令，与本次合计最多 5 条。可只批本次。确认本次生效后用 wake 的 approval_id 绑定一次定时唤醒。专用访客档案不可用"),
      command: z.string().trim().min(1).max(200).optional().describe("只批一条时：程序名"),
      args: z.array(z.string().max(100_000)).max(10_000).optional().describe("只批一条时：参数"),
      cwd: z.string().trim().max(4000).optional().describe("只批一条时：执行目录，不写就不限"),
      chat_id: z.string().optional().describe("发到哪个群（oc_…）；给了 reply_to 就不用填"),
      reply_to: z.string().optional().describe("回复在哪条消息下（om_…），通常是这件事的那条消息；话题里的消息配 in_thread=true"),
      in_thread: z.boolean().optional(),
      approvers: z.array(z.string().trim().min(1).max(200)).min(1).max(20).describe("谁可以批准：omem 成员的名字、邮箱或 id（例如值班名单）；不是 omem 成员、或没有关联飞书的会报错"),
      mentions: z.array(z.string().trim().min(1).max(200)).max(20).optional().describe("@ 谁：approvers 里的人（例如本周值班的那位）；不传就 @ 全部审批人"),
      title: z.string().trim().min(1).max(60).describe("卡片标题，例如“改员工号审核状态”"),
      summary: z.string().trim().min(1).max(1000).describe("给审批人看的一两句：这件事是什么、这些命令会改什么"),
      expire_hours: z.number().min(0.1).max(72).optional().describe("卡片多久内有效，默认按规则（不超过规则的期限）"),
    }),
    handler: async (ctx, a) => {
      if (ctx.larkDraft) throw new HttpError(400, "这次任务的飞书消息是草稿模式，不能发审批卡片");
      if (!isToolOwner(ctx.userId) || (ctx.commandHomeUser === null && ctx.role !== "guest")) {
        ctx = await requireCurrentGroup(ctx);
        if (!a.chat_id && !a.reply_to) a = { ...a, chat_id: ctx.larkChats![0] };
      }
      // Only this card may go to the guest's chat. Other tools keep the token's empty chat list.
      const guest = ctx.role === "guest" && ctx.runId ? (await getRun(ctx.app, ctx.runId)).input as GuestAsk : undefined;
      if (guest?.guestSpec) {
        ctx = { ...ctx, larkChats: [guest.chatId], larkBot: guest.bot };
        if (!a.reply_to && !a.chat_id) a = { ...a, chat_id: guest.chatId };
      }
      if (!a.chat_id && !a.reply_to) throw new HttpError(400, "要写 reply_to（这件事的那条消息）或 chat_id");
      if (!!a.commands === !!a.command) throw new HttpError(400, "commands 和 command 二选一：几条命令用 commands，一条可以用 command + args");
      const calls = a.commands ?? [{ command: a.command!, args: a.args ?? [], cwd: a.cwd }];
      const chat = await larkGuard(ctx, { chat_id: a.chat_id, reply_to: a.reply_to, in_thread: a.in_thread });
      if (!chat) throw new HttpError(400, "审批卡片要发在群里或私聊里");
      const { requestCommandApproval } = await import("../../../../kernel/agent/commands/command-gate.ts");
      return requestCommandApproval(ctx, { calls, followUp: a.follow_up, chatId: chat,
        target: a.reply_to ? { replyTo: a.reply_to, inThread: a.in_thread } : { chatId: chat },
        approvers: a.approvers, mentions: a.mentions, title: a.title, summary: a.summary, expireHours: a.expire_hours });
    },
  });
}
