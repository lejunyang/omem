import type { Origins } from "../../kernel/base/message-origins.ts";

/** “有人找你”的回复样本和跟进问题共用这个默认关注。 */
export const DEFAULT_CONTEXT_ID = "listen_default";

/** 回复样本中只取消息，排除会议和本人对事项的取舍。 */
export const NOT_MEETING = "chat_kind not in ('meeting', 'item')";

export type ProblemState = "open" | "waiting" | "blocked" | "closed";
export type Problem = {
  id: string; contextId: string; chatId: string; topicId: string; title: string; state: ProblemState;
  known: string; awaiting: string; doneWhen: string; conclusion: string; recheckAt: string | null;
  runId: string | null; rounds: number; createdAt: string; updatedAt: string; closedAt: string | null;
  /** Messages up to here were looked at (a screening found nothing in them, or the handler saw them). */
  seenMs: number;
  sourceSpaces: Origins;
};
