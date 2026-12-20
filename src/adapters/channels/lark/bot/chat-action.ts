import type { App } from "../../../../core/app.ts";
import { HttpError } from "../../../../core/util.ts";
import { receive } from "../../../../kernel/agent/session/inbox.ts";
import { addRunEvent } from "../../../../kernel/agent/runs/events.ts";
import { captureSpace } from "../../../../kernel/identity/capture-space.ts";
import { can, isOwner } from "../../../../kernel/identity/permissions.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { larkCli } from "../lark-cli.ts";
import { sendLark } from "../messages/lark-send.ts";
import { larkConfig } from "../module/config.ts";
import { chatSource, ensureBotHere, openIdOf, type MessageActionResult } from "./lark-message-action.ts";

type Peer = { openId: string; name: string };
export type QuickCreate = { requester: string; peer?: Peer };

type ListedChat = { chat_id: string; chat_mode: string; name?: string; p2p_target_type?: string; p2p_target_id?: string };

/** A chat id is shared across apps, the other person's open_id is not. Use the submitter's own list. */
export async function privatePeer(app: App, userId: string, chatId: string): Promise<Peer | null> {
  if (!can(app, userId, "connector.use")) return null;
  return asLarkUser(app, userId, async () => {
    const args = ["im", "+chat-list", "--types", "p2p", "--sort", "active_time", "--page-size", "100", "--as", "user", "--format", "json"];
    let token: string | undefined;
    for (let page = 0; page < 3; page++) {
      const r = await larkCli(token ? [...args, "--page-token", token] : args, 15_000);
      const d = r?.data ?? r;
      const c = (d?.chats as ListedChat[] | undefined)?.find(c => c.chat_id === chatId);
      if (c) {
        if (c.chat_mode !== "p2p" || c.p2p_target_type !== "user" || !c.p2p_target_id || !/^ou_[\w-]+$/.test(c.p2p_target_id)) return null;
        return { openId: c.p2p_target_id, name: c.name?.trim() || "私聊对方" };
      }
      token = d?.has_more ? d.page_token : undefined;
      if (!token) break;
    }
    return null;
  }).catch(() => null);
}

type ChatAction = { action: "here" | "create"; chatId?: string; instruction: string };

/** No selected message: either start a normal group turn, or ask privately to name and create a group. */
export async function handleChatAction(app: App, userId: string, input: ChatAction): Promise<MessageActionResult> {
  const cfg = larkConfig(app);
  if (!cfg.enabled || !cfg.webApp || !cfg.appId) throw new HttpError(400, "请先启用飞书机器人和网页应用");
  const instruction = input.instruction.trim();
  if (!instruction) throw new HttpError(400, "写一句要做什么");
  const here = input.action === "here";
  let chatId: string, chatName: string | null = null, opening: string | undefined;
  let text: string, joined = false, create: QuickCreate | undefined;
  if (here) {
    if (!input.chatId) throw new HttpError(400, "飞书没有提供群聊信息");
    chatId = input.chatId;
    const source = await chatSource(app, userId, chatId);
    await ensureBotHere(app, userId, chatId, source, "chat-action");
    joined = !source.botIn;
    chatName = source.name;
    text = `请在当前群里处理下面的要求。群里能看到回答，请勿转述我的指令。\n${instruction}`;
  } else {
    const me = openIdOf(app, userId);
    if (!me) throw new HttpError(400, "请先绑定飞书账号");
    const peer = input.chatId ? await privatePeer(app, userId, input.chatId) : null;
    if (input.chatId && !peer) throw new HttpError(400, "无法确认私聊对方，请重新打开加号菜单，或在机器人私聊中写明联系人");
    create = { requester: userId, ...(peer && { peer }) };
    text = [
      "请按下面的要求起一个简短的群名，用 lark_chat_create 建群。我当群主，机器人留在群里。",
      peer ? "工具会自动加入当前私聊对方，people 只填另外指定的人。" : "people 只填指定的联系人，没指定就传空数组。",
      "用 lark_read 的 contact +search-user 查联系人，拼音或简称也先查。重名、只凭拼音不能确定或没找到时，用 ask_user 先在这里问我，wait_answer 等我选好再建群。群里只发适合公开的内容。",
      instruction,
    ].join("\n");
    const dm = await sendLark({ userId: me, bot: "main" }, { markdown: "正在准备建群，名单有疑问会在这里问你。" });
    if (!dm.chatId) throw new HttpError(502, "飞书没有返回机器人私聊的会话 ID");
    chatId = dm.chatId;
    opening = dm.messageId;
  }
  const r = await receive(app, {
    channel: "lark", chatId, userId, isGroup: here, text,
    spaceId: here ? captureSpace(app, "lark", chatId, userId) : isOwner(app, userId) ? cfg.defaultSpace : undefined,
    externalMessageId: opening, mergeMs: 0, postAnswer: true,
    meta: { chatAction: input.action },
    runInput: create ? { larkQuickCreate: create } : undefined,
  });
  if (!r.runId) throw new HttpError(409, r.reply || "助手没有启动，请稍后再试");
  if (joined) addRunEvent(app, r.runId, "status", { text: "已用你的飞书身份把机器人拉进当前群", chatId, actingAs: userId });
  return { conversationId: r.thread.id, runId: r.runId, chatId, chatName, link: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`, attachments: 0, problems: [] };
}
