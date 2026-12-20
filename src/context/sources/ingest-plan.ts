import type { App } from "../../core/app.ts";
import { iterate, one } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import type { DecisionPlan } from "../../kernel/asks/decision-plan.ts";
import { chatOfUri } from "../../kernel/channels/chat-uri.ts";
import { sourceVisible } from "../../kernel/identity/visibility.ts";

export const ingestPlan = {
  task: "ingest-precheck",
  questions: [
    { id: "mine", type: "yesno", instructions: "新行里有没有要本人做、问本人、等本人回复，或影响本人手上事项的事？本人指这次整理所属的用户。" },
    { id: "facts", type: "yesno", instructions: "新行里有没有值得记下来的新事实、约定、决定，或对之前结论的更正？" },
    { id: "alert", type: "yesno", instructions: "新行里有没有需要尽快让本人知道的情况，比如出了问题、临近截止时间或有人在催？" },
    { id: "profile", type: "yesno", instructions: "新行里有没有关于群的用途、谁负责什么的新信息？" },
  ],
  context: { chat: 500, people: 800, items: 1000, findings: 800, pace: 500 },
  combine: { mode: "any", threshold: 0.7 },
} as const satisfies DecisionPlan;

type ChatSource = { uri: string; meta: string };

function planChatId({ uri, meta }: ChatSource): string {
  const { chatId } = JSON.parse(meta);
  return typeof chatId === "string" ? chatId : chatOfUri(uri) ?? uri.slice(uri.indexOf(":") + 1);
}

/** 同一会话的副本和按月保存的历史只算一次。回放也能用已删除材料留下的地址。 */
export function ingestChatIds(app: App, sourceIds: string[], requireAll = false): string[] {
  const chats = new Set<string>();
  for (const id of sourceIds) {
    const source = one<ChatSource>(app.db, "select uri,meta from sources where kind='chat' and id=?", id);
    if (source) chats.add(planChatId(source));
    else if (requireAll) return [];
  }
  return [...chats];
}

export function resolvePlanChat(app: App, chat: string, userId: string, spaces: string[] | null): string {
  const id = chat.replace(/^src:/, "");
  const chats = iterate<ChatSource & { id: string; space_id: string }>(app.db,
    `select id,space_id,uri,meta from sources where kind='chat' and deleted_at is null
      and (id=? or uri like ? or cast(meta as text) like ?)`, id, `%:${chat}%`, `%${chat}%`);
  for (const source of chats) {
    const key = planChatId(source);
    if ((source.id === id || key === chat) && (!spaces || spaces.includes(source.space_id))
      && sourceVisible(app, userId, source.id) === true) return key;
  }
  throw new HttpError(403, "找不到可读的会话材料");
}
