import type { App } from "../../core/app.ts";
import { iterate, one } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { sceneThreshold } from "../../kernel/asks/decision-log.ts";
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
export async function ingestChatIds(app: App, sourceIds: string[], requireAll = false): Promise<string[]> {
  const chats = new Set<string>();
  for (const id of sourceIds) {
    const source = await one<ChatSource>(app.db, "select uri,meta from sources where kind='chat' and id=?", id);
    if (source) chats.add(planChatId(source));
    else if (requireAll) return [];
  }
  return [...chats];
}

export async function resolvePlanChat(app: App, chat: string, userId: string, spaces: string[] | null): Promise<string> {
  const id = chat.replace(/^src:/, "");
  const chats = iterate<ChatSource & { id: string; space_id: string }>(app.db,
    `select id,space_id,uri,meta from sources where kind='chat' and deleted_at is null
      and (id=? or uri like ? or cast(meta as text) like ?)`, id, `%:${chat}%`, `%${chat}%`);
  for await (const source of chats) {
    const key = planChatId(source);
    if ((source.id === id || key === chat) && (!spaces || spaces.includes(source.space_id))
      && await sourceVisible(app, userId, source.id) === true) return key;
  }
  throw new HttpError(403, "找不到可读的会话材料");
}

export const INGEST_KINDS = { chat: "只是闲聊或已知的", unsure: "说不准是哪一类", fact: "新的事实", decision: "决定或进展", todo: "要办的事", correction: "更正旧结论" };

/** 四道题说有值得看的之后再问一次：主要说什么，是不是在说某件没结的事项。候选事项由宿主按这批内容列出。 */
export const ingestKindPlan = {
  task: "ingest-kind",
  label: "要细读的这批主要说什么",
  about: "上一步说这批有值得看的，再判一次主要说什么、是不是在说你某件没结的事项。只是闲聊或已知的不细读，其余把判断交给细读的模型先核对。判不出来就照常细读。",
  outcomes: INGEST_KINDS,
  proposer: "ingest",
  chatIds: ingestChatIds,
  resolveChat: resolvePlanChat,
  async plan(app: App): Promise<DecisionPlan> {
    return {
      task: this.task, scene: { name: "ingest-kind", questionId: this.task },
      questions: [
        { id: this.task, type: "choice", instructions: "新行主要在说什么？背景里最近的整理结果已经有的不算新。几类都有时，选对本人最要紧的一类。", options: INGEST_KINDS },
        { id: "item", type: "choice", aside: true, instructions: "新行主要在说下面哪一件没结的事项？说的是同一件事才选，只是主题相近选 none。", options: { none: "都不是" } },
      ],
      context: { chat: 500, people: 800, items: 1000, findings: 800 },
      combine: { mode: "choice", threshold: await sceneThreshold(app, "ingest-kind", null), order: Object.keys(INGEST_KINDS) },
    };
  },
};
