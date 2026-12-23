import type { App } from "../../../../core/app.ts";
import { all } from "../../../../core/db.ts";
import { localStamp } from "../../../../core/util.ts";

/** 群里说过的话，给访客档案当材料：访客试答和先由访客档案答的持续跟进用同一种写法。 */
export type ChatLine = { sender_id: string | null; sender_name: string; sender_kind: string; content: string; create_ms: number };
const MAX_CHARS = 16_000;

export const messagesBetween = (app: App, chatId: string, after: number, until: number) => all<ChatLine>(app.db,
  "select sender_id, sender_name, sender_kind, content, create_ms from lark_messages where chat_id = ? and create_ms > ? and create_ms <= ? order by create_ms, message_id limit 400", chatId, after, until);
export const isHuman = (m: ChatLine) => m.sender_kind === "user" || m.sender_kind === "owner";

export function transcript(app: App, lines: ChatLine[]) {
  const said = lines.map(m => `[${localStamp(new Date(m.create_ms).toISOString(), app.config.timezone)}] ${m.sender_name}${isHuman(m) ? "" : "（机器人）"}：${m.content}`).join("\n");
  return said.length > MAX_CHARS ? "…（更早的略）\n" + said.slice(-MAX_CHARS) : said;
}
