import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { messageSourceSpaces } from "../../../../kernel/identity/capture-space.ts";
import type { ChannelEvent } from "../../../../kernel/channels/events.ts";
import { larkCli } from "../lark-cli.ts";
import { larkConfig } from "../module/config.ts";
import { capturedRuleMessage, fetchMessages, ownerOpenId } from "../lark-personal.ts";
import { flattenReplies, isApp, mentionIds, messageText, parentOf, timeMs, type LarkMessage } from "./lark-messages.ts";

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");

function said(ownApp: string | undefined, m: LarkMessage, owner: string | undefined, topicId: string | null) {
  return {
    id: m.message_id, at: timeMs(m.create_time),
    who: ownApp && m.sender?.id === ownApp ? "omem 机器人" : (m.sender?.name ?? "?"),
    kind: owner && m.sender?.id === owner ? "owner" as const : isApp(m) ? "bot" as const : "user" as const,
    text: messageText(m), parentId: parentOf(m) || null, topicId: m.thread_id ?? topicId,
  };
}

/** 只读讨论列表；合并存储和参与判断由规则环节完成。 */
export async function fromCli(app: App, chatId: string, topicId: string | null, sinceMs: number) {
  const args = topicId
    ? ["im", "+threads-messages-list", "--thread", topicId, "--order", "desc"]
    : ["im", "+chat-messages-list", "--chat-id", chatId, "--order", "desc", "--start", iso(sinceMs), "--end", iso(Date.now() + 60_000)];
  const v = await larkCli([...args, "--page-size", "50", "--no-reactions", "--as", "user", "--format", "json"], 60_000);
  const owner = await ownerOpenId();
  const { appId } = larkConfig(app);
  return flattenReplies(v.data?.messages ?? [])
    .filter((m) => !m.deleted && m.msg_type !== "system")
    .map((m) => said(appId, m, owner, topicId));
}

/** 保留分页时的来源快照，避免事件转换补入材料后改变原来源空间。 */
export async function search(app: App, queries: string[], start: number, end: number): Promise<ChannelEvent[]> {
  const owner = await ownerOpenId();
  if (!owner) return [];
  const seen = new Set<string>();
  const events: ChannelEvent[] = [];
  const origins = new Map<string, string[] | undefined>();
  const collect = async (args: string[], kind: "group" | "p2p") => {
    const candidate = (m: LarkMessage) => m.chat_id && !seen.has(m.message_id) && m.msg_type !== "system" && m.sender?.id !== owner;
    const addressed = (m: LarkMessage) => kind === "p2p" || mentionIds(m).includes(owner);
    const messages = await fetchMessages(args, start, end, { pages: 2, async onPage(page) {
      const fresh = page.filter(m => candidate(m) && addressed(m) && !origins.has(m.message_id));
      const spaces = await messageSourceSpaces(app, "lark", fresh.map(m => ({ id: m.message_id, chatId: m.chat_id })));
      fresh.forEach((m, i) => origins.set(m.message_id, spaces[i]));
    } });
    for (const m of messages) {
      if (!candidate(m)) continue;
      seen.add(m.message_id);
      // 未点名的群消息也占去重位置；规则环节按原先的顺序筛选。
      if (!addressed(m)) {
        events.push({ key: `lark:${m.message_id}`, kind: "message", at: new Date(timeMs(m.create_time)).toISOString(),
          chat: { id: m.chat_id!, name: m.chat_name ?? m.chat_id!, kind },
          message: { id: m.message_id, text: messageText(m), type: m.msg_type, mentionsOwner: false, mentionsBot: false }, via: "capture" });
        continue;
      }
      events.push({ ...await eventOf(app, m, kind, owner), sourceSpaces: origins.get(m.message_id) });
    }
  };
  for (const q of queries) {
    const query = q ? ["--query", q] : [];
    await collect(["+messages-search", ...query, "--at-chatter-ids", owner, "--chat-type", "group"], "group");
    await collect(["+messages-search", ...query, "--chat-type", "p2p"], "p2p");
  }
  return events;
}

async function eventOf(app: App, m: LarkMessage, kind: "group" | "p2p", owner: string) {
  const chatName = m.chat_name ?? (await one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ?", m.chat_id!))?.name ?? m.sender?.name ?? m.chat_id!;
  return capturedRuleMessage(app, { id: m.chat_id!, name: chatName, kind }, m, owner);
}

/** 等待步骤的一页只读消息，时间和文本匹配由规则环节完成。 */
export async function waitMessages(app: App, chatId: string, sinceMs: number, endMs: number) {
  const owner = await ownerOpenId();
  const messages = await fetchMessages(["+chat-messages-list", "--chat-id", chatId, "--order", "asc"], sinceMs, endMs, { pages: 1 });
  const { appId } = larkConfig(app);
  return messages.filter(m => m.msg_type !== "system").map(m => ({ ...said(appId, m, owner, null), who: m.sender?.name ?? "?" }));
}
