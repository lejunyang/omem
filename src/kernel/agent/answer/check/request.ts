// 这次运行要它做什么，判“长短合不合适”这类问题时对照着看。docs/v2/kernel/output-check.md 第 4 节。
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { json, truncate } from "../../../../core/util.ts";
import { messagesById } from "../../session/threads.ts";

/** 最多给模型看这么多字。 */
const MAX_CHARS = 1200;
/** 对话的消息编号、规则写的要求（loops/rules/actions.ts）、访客的提问，一次运行只有一种。 */
type Asking = { conversationId?: string; messageIds?: string[]; rule?: { wants?: string }; text?: string };

/** 规则触发的是规则写的要求，访客的是他的提问，对话是对方这一轮说的话；到点唤醒、没有人开口的是空的。 */
export async function requestOf(app: App, runId: string): Promise<string> {
  const row = await one<{ input: string }>(app.db, "select input from runs where id = ?", runId);
  const { conversationId, messageIds, rule, text } = json<Asking>(row?.input ?? "{}", {});
  const said = conversationId && messageIds ? (await messagesById(app, conversationId, messageIds)).filter(m => m.role === "user" && !m.meta.wake).map(m => m.text).join("\n") : "";
  return truncate((rule?.wants ?? (said || text || "")).trim(), MAX_CHARS);
}
