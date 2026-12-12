import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { scopeFor } from "../../core/users.ts";

/** A personal summary uses the user's own space and shared work, even on a single-admin
 * installation where that person can open other people's personal spaces for maintenance. */
export function personalContextSpaces(app: App, userId: string) {
  const ids = all<{ id: string }>(app.db, "select id from spaces where kind <> 'personal' or owner_id = ?", userId).map(s => s.id);
  return scopeFor(app, userId, ids) ?? ids;
}

/** Same attribution as ownerMoves: synthetic instructions, wakes and other speakers are not
 * the conversation owner's words. Used with aliases m (messages) and c (conversations). */
export const OWNER_WORDS = `m.role='user' and coalesce(json_extract(m.meta,'$.userId'),'owner')=c.user_id
  and json_extract(m.meta,'$.speaker') is null and json_extract(m.meta,'$.asker') is null and json_extract(m.meta,'$.wake') is null
  and json_extract(m.meta,'$.command') is null and json_extract(m.meta,'$.agentReport') is null and json_extract(m.meta,'$.codeResult') is null and json_extract(m.meta,'$.itemStepApproval') is null
  and json_extract(m.meta,'$.fromAsk') is null and json_extract(m.meta,'$.submission') is null`;

export function recentUserMessages(app: App, userId: string, since: string, limit: number) {
  return all<{ id: string; conversation_id: string; text: string; created_at: string }>(
    app.db,
    `select m.id, m.conversation_id, m.text, m.created_at from messages m join conversations c on c.id=m.conversation_id
       where c.user_id=? and ${OWNER_WORDS} and m.created_at > ? order by m.created_at desc limit ?`,
    userId, since, limit,
  );
}
