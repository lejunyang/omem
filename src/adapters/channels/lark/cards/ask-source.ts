import type { App } from "../../../../core/app.ts";
import { truncate, webLink } from "../../../../core/util.ts";
import { nameForOthers } from "../../../../core/users.ts";
import type { Ask } from "../../../../kernel/asks/asks.ts";
import { canReadThread, findThread, type Thread } from "../../../../kernel/agent/session/threads.ts";
import { can } from "../../../../kernel/identity/permissions.ts";
import { chatName } from "../../../../kernel/agent/run/run-scope.ts";
import { cardText, type CardBlock, type CardButton } from "../messages/lark-send.ts";

/** Only ask_user(to). Delegated approvals and credential requests have separate rules. */
export async function askSourceThread(app: App, ask: Ask) {
  if (ask.kind !== "question" || !ask.askedBy || ask.handler || !ask.conversationId) return null;
  const t = await findThread(app, ask.conversationId);
  return t && t.userId === ask.askedBy && await can(app, ask.userId, "space.read", t.spaceId) ? t : null;
}

export function isAskGroup(t: Thread | null): t is Thread & { key: string } {
  return !!t?.settings.group && (t.channel === "lark" || t.channel.startsWith("lark:")) && !!t.key?.startsWith("oc_");
}

export type GroupAccess = "member" | "outside" | "requested" | "unknown";

/** Links never grant access. A join is a separate action, outside the answer form. */
export async function sourceBlocks(app: App, ask: Ask, access?: GroupAccess): Promise<CardBlock[] | null> {
  const thread = await askSourceThread(app, ask);
  if (!thread) return null;
  const pending = ask.status === "pending";
  const asker = cardText(await nameForOthers(app, thread.userId));
  const links: string[] = [];
  const buttons: CardButton[] = [];
  let note = pending ? `${asker} 的助手替 ta 问你，回答会交给 ta。` : `由${asker}发起`;
  if (isAskGroup(thread)) {
    const [chatId, topic] = thread.key.split("#");
    const title = (await chatName(app, chatId)).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    const from = title && title !== chatId ? `群「${cardText(truncate(title, 40))}」` : "飞书群";
    note = `来自${from} · 由${asker}发起` + (pending ? "，答复转给发起人" : "");
    if (!pending || access !== "outside") {
      const url = `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}${topic ? `&openThreadId=${encodeURIComponent(topic)}` : ""}`;
      links.push(`[打开群聊 →](${url})`);
    }
    if (pending && (access === "outside" || access === "unknown")) buttons.push({ text: "拉我进群", value: "ask:join" });
    if (pending && access === "requested") note += " 已申请进群，等待群管理员批准。";
  }
  if (await canReadThread(app, ask.userId, thread)) {
    const url = webLink(app, `#/ask/${encodeURIComponent(thread.id)}`);
    if (/^https?:/.test(url)) {
      if (buttons.length) buttons.push({ text: "看完整对话", url });
      else links.push(`[看完整对话 →](${url})`);
    }
  }
  const blocks: CardBlock[] = [{ note }];
  if (links.length) blocks.push({ element: { tag: "markdown", content: links.join("　　"), text_size: "notation" } });
  if (buttons.length) blocks.push({ buttons });
  return blocks;
}
