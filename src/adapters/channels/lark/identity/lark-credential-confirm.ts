import type { App } from "../../../../core/app.ts";
import { learnBotPerson } from "./lark-people.ts";
import { notify } from "../../../../kernel/asks/notify.ts";
import { OWNER, userName } from "../../../../core/users.ts";
import { larkOpenIdOf } from "./open-id.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { getAsk, type Ask } from "../../../../kernel/asks/asks.ts";
import { findThread } from "../../../../kernel/agent/session/threads.ts";
import { one } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { addRunEvent } from "../../../../kernel/agent/run/runs.ts";
import type { Thread } from "../../../../kernel/agent/session/threads.ts";
import { botOfChannel } from "../bot-context.ts";
import { botAddFailure, larkClientFor, larkOwnerOpenId } from "../messages/lark-send.ts";
import { addChatMembers } from "./lark-invite.ts";
import { postEphemeralAsk } from "../cards/lark-asks.ts";

export async function inChat(bot: string, chatId: string, person: string, type: string) {
  let token: string | undefined;
  for (let page = 0; page < 100; page++) {
    const r = await larkClientFor(bot).im.chatMembers.get({ path: { chat_id: chatId },
      params: { member_id_type: type, page_size: 100, page_token: token } });
    if (r.code || !Array.isArray(r.data?.items) || r.data.trigger_security_conf_limit) break;
    if (r.data.items.some((m: {member_id: string}) => m.member_id === person)) return true;
    if (r.data.has_more === false) return false;
    if (!r.data.page_token || r.data.page_token === token) break;
    token = r.data.page_token;
  }
  throw new Error("无法确认群成员名单");
}

/** The source group of a question (a credential question's, one asked for someone else), and how this group's bot knows the person asked. */
export async function holderChat(app: App, holder: string, thread: Thread) {
  if (!thread.settings.group || !(thread.channel === "lark" || thread.channel.startsWith("lark:"))) return;
  const chatId = thread.key?.split("#")[0];
  if (!chatId) return;
  const bot = botOfChannel(thread.channel);
  const mainId = holder === OWNER ? larkOwnerOpenId(app, "main") : await larkOpenIdOf(app, holder);
  const mainPerson = () => mainId ? learnBotPerson(app, larkClientFor("main"), mainId) : null;
  const target = bot === "main" ? mainId : holder === OWNER ? larkOwnerOpenId(app, bot) : (await mainPerson())?.userId;
  if (!target) return;
  return { chatId, bot, target, type: target.startsWith("ou_") ? "open_id" : "user_id", mainPerson };
}

/** Whether a credential question offers its holder the way into the source group (the card's 进入群聊). */
export const credentialChatOf = (thread: Thread | null) =>
  !!thread?.settings.group && (thread.channel === "lark" || thread.channel.startsWith("lark:")) && !!thread.key?.split("#")[0];

/**
 * The holder's card in the source group too, only when they are already in it: nobody is pulled into
 * someone else's group to be asked. The card in their private chat has 进入群聊 for them to choose.
 */
export async function remindHolderInGroup(app: App, ask: Ask, thread: Thread, _runId: string) {
  const where = await holderChat(app, ask.userId, thread);
  if (!where || !await inChat(where.bot, where.chatId, where.target, where.type)) return;
  if ((await getAsk(app, ask.id)).status === "pending") await postEphemeralAsk(app, ask, where.chatId, where.bot, where.target);
}

/**
 * The holder pressed 进入群聊 on their credential card: the bot adds them to the group the question came
 * from. Only the holder, while the question is open. When the bot cannot and the owner turned on
 * `credentials.confirm.inviteAsOwner`, the owner's identity adds them (the holder asked for it by pressing).
 */
export async function joinCredentialChat(app: App, askId: string, by: string | null | undefined): Promise<string> {
  const row = await one<{ user_id: string; context: string | null; status: string }>(app.db, "select user_id,context,status from asks where id=?", askId);
  const context = row ? JSON.parse(row.context ?? "{}") as { handler?: string; chatThread?: string; fromRun?: string } : {};
  if (!row || context.handler !== "credential-confirm" || !context.chatThread) throw new HttpError(404, "这张卡没有可进的群");
  if (by !== row.user_id) throw new HttpError(403, "只有被问到的人能用这个按钮");
  if (row.status !== "pending") throw new HttpError(409, "这次确认已结束");
  const thread = await findThread(app, context.chatThread);
  const where = thread && await holderChat(app, row.user_id, thread);
  if (!where) throw new HttpError(404, "找不到提问的群");
  if (await inChat(where.bot, where.chatId, where.target, where.type)) return "你已经在这个群里";
  const runId = context.fromRun ?? null, holder = row.user_id;
  const record = async (by: "bot" | "owner", result: string) => {
    await audit(app, holder, "credentials.confirm.join", where.chatId, { askId, runId, holder, by, result });
    if (runId) await addRunEvent(app, runId, "status", { text: `${await userName(app, holder)}点了进入群聊：${result}`, askId });
  };
  let why: string;
  try {
    const r = await larkClientFor(where.bot).im.chatMembers.create({ path: { chat_id: where.chatId },
      params: { member_id_type: where.type, succeed_type: 1 }, data: { id_list: [where.target] } });
    if (r.data?.pending_approval_id_list?.includes(where.target)) { await record("bot", "等待群管理员批准"); return "已申请，等群管理员批准"; }
    if (!r.code && r.data && !r.data.invalid_id_list?.length && !r.data.not_existed_id_list?.length) { await record("bot", "已加入"); return "已把你拉进群"; }
    why = `飞书拒绝了（${r.code || "成员不可用"}）`;
  } catch (error) { why = botAddFailure(error); }
  if (!app.config.credentials.confirm.inviteAsOwner) {
    await record("bot", why);
    throw new HttpError(502, `没能拉你进群：${why}`);
  }
  const person = await where.mainPerson();
  const id = person?.cliOpenId || person?.userId;
  let result = "加入失败";
  try {
    if (!id) throw new Error("缺少本人身份可用的飞书标识");
    const added = await addChatMembers(where.chatId, person!.cliOpenId ? "open_id" : "user_id", [id]);
    if (added.pending.length) result = "等待群管理员批准";
    else if (!added.invalid.length && !added.notExisted.length) result = "已加入";
  } finally {
    await record("owner", result);
    await audit(app, OWNER, "credentials.confirm.invite", where.chatId, { askId, runId, holder, result });
    await notify(app, { userId: OWNER, title: "凭据确认使用了你的身份邀请持有人",
      body: `${await userName(app, holder)} 点了进入群聊 · ${thread!.title || "来源群"}（${where.chatId}） · ${result}。机器人拉不进：${why}。确认编号 ${askId}。`, link: runId ? `#/runs/${runId}` : "#/runs" });
  }
  if (result === "已加入") return "已把你拉进群";
  if (result === "等待群管理员批准") return "已申请，等群管理员批准";
  throw new HttpError(502, `没能拉你进群：${why}`);
}
