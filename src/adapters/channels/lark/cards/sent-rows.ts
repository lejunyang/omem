import type { App } from "../../../../core/app.ts";
import { one, run } from "../../../../core/db.ts";
import { now } from "../../../../core/util.ts";
import type { SentRecord } from "./lark-feedback.ts";

// The `lark_sent` row alone, without what an answer sets off (lark-feedback.ts recordLarkSent): progress
// cards (lark-cot.ts) record theirs here, so loading the session code does not load the agent runtime.
export async function conversationOfRun(app: App, runId: string | null | undefined) {
  if (!runId) return null;
  return (await one<{ c: string | null }>(app.db, "select coalesce(json_extract(input, '$.conversationId'), json_extract(input, '$.threadId')) c from runs where id = ?", runId))?.c ?? null;
}

export async function insertLarkSent(app: App, s: SentRecord) {
  if (!s.messageId) return null;
  const conversationId = s.conversationId ?? await conversationOfRun(app, s.runId);
  await run(
    app.db,
    `insert into lark_sent(message_id, chat_id, run_id, conversation_id, purpose, bot, at) values(?,?,?,?,?,?,?)
     on conflict(message_id) do update set chat_id = coalesce(excluded.chat_id, lark_sent.chat_id), run_id = coalesce(excluded.run_id, lark_sent.run_id),
       conversation_id = coalesce(excluded.conversation_id, lark_sent.conversation_id), purpose = excluded.purpose`,
    s.messageId,
    s.chatId ?? null,
    s.runId ?? null,
    conversationId,
    s.purpose,
    s.bot,
    now(),
  );
  return conversationId;
}
