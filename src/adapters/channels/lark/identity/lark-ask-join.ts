import type { App } from "../../../../core/app.ts";
import { HttpError } from "../../../../core/util.ts";
import { userName } from "../../../../core/users.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { addRunEvent } from "../../../../kernel/agent/run/runs.ts";
import { getAsk, type Ask } from "../../../../kernel/asks/asks.ts";
import { botAddFailure, larkClientFor } from "../messages/lark-send.ts";
import { askSourceThread, isAskGroup, type GroupAccess } from "../cards/ask-source.ts";
import { holderChat, inChat } from "./lark-credential-confirm.ts";

/** A slow or unavailable membership list must not prevent delivery. Retry on an explicit click. */
export async function askGroupAccess(app: App, ask: Ask): Promise<GroupAccess | undefined> {
  const thread = await askSourceThread(app, ask);
  if (!isAskGroup(thread)) return;
  const check = async (): Promise<GroupAccess | undefined> => {
    const where = await holderChat(app, ask.userId, thread);
    if (!where) return;
    return await inChat(where.bot, where.chatId, where.target, where.type) ? "member" : "outside";
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([check(), new Promise<"unknown">(resolve => { timer = setTimeout(() => resolve("unknown"), 1500); })]);
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The person asked pressed 拉我进群 on a question someone's assistant asked them (ask_user with `to`):
 * the bot of the asker's group adds them, so they can read the discussion before answering. Only the
 * person asked, only into the group the question came from, only as the bot; pressing it does not answer.
 */
export async function joinAskChat(app: App, askId: string, by: string | null | undefined): Promise<{ content: string; access: "member" | "requested" }> {
  const ask = await getAsk(app, askId);
  if (by !== ask.userId) throw new HttpError(403, "只有被问到的人能用这个按钮");
  if (ask.status !== "pending") throw new HttpError(409, "这次提问已结束");
  const thread = await askSourceThread(app, ask);
  if (!isAskGroup(thread)) throw new HttpError(404, "这张卡没有可进的群");
  const where = await holderChat(app, ask.userId, thread);
  if (!where) throw new HttpError(404, "找不到提问的群");
  if (await inChat(where.bot, where.chatId, where.target, where.type)) return { content: "你已经在这个群里", access: "member" };
  const current = await getAsk(app, askId);
  const source = await askSourceThread(app, current);
  if (current.status !== "pending" || current.userId !== by || !isAskGroup(source) || source.key !== thread.key || source.channel !== thread.channel)
    throw new HttpError(409, "提问已结束或来源已变，无法进群");
  const record = async (result: string) => {
    await audit(app, ask.userId, "asks.join_source_chat", where.chatId, { askId, runId: ask.runId, askedBy: ask.askedBy, result });
    if (ask.runId) await addRunEvent(app, ask.runId, "status", { text: `${await userName(app, ask.userId)}点了拉我进群：${result}`, askId });
  };
  let why: string;
  try {
    const r = await larkClientFor(where.bot).im.chatMembers.create({ path: { chat_id: where.chatId },
      params: { member_id_type: where.type, succeed_type: 1 }, data: { id_list: [where.target] } });
    if (r.data?.pending_approval_id_list?.includes(where.target)) { await record("等待群管理员批准"); return { content: "已申请，等群管理员批准", access: "requested" }; }
    if (!r.code && r.data && !r.data.invalid_id_list?.length && !r.data.not_existed_id_list?.length) { await record("已加入"); return { content: "已把你拉进群", access: "member" }; }
    why = `飞书拒绝了（${r.code || "成员不可用"}）`;
  } catch (error) { why = botAddFailure(error); }
  await record(why);
  throw new HttpError(502, `没能拉你进群：${why}`);
}
