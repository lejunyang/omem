import type { App } from "../../core/app.ts";
import { all } from "../../core/db.ts";
import { toAsk, type AskRow, type Ask } from "./asks.ts";
import { addressedTo } from "./recipients.ts";
import { fieldsText, type ViewComponent } from "./ui-blocks.ts";

type RecordOfAsk = Pick<Ask, "kind" | "question" | "options"> &
  Partial<Pick<Ask, "id" | "status" | "approved" | "choice" | "answer" | "lapsed" | "lapsedAs" | "handler">> &
  { view?: ViewComponent[]; fields?: string };

/** Called after the run access check. Displays follow GET /api/ui/:id, answers have their own recipients. */
export async function runCards(app: App, runId: string, reader: string, conversation?: { id: string; user_id: string }) {
  const views = (await all<{ id: string; title: string; components: string }>(app.db,
    "select id, title, components from ui_views where run_id = ? order by created_at, id", runId))
    .map(v => ({ id: v.id, title: v.title, components: JSON.parse(v.components) as ViewComponent[] }));
  const asks: RecordOfAsk[] = [];
  for (const row of await all<AskRow>(app.db, "select * from asks where run_id = ? order by created_at, id", runId)) {
    const context = JSON.parse(row.context ?? "{}");
    if (context.notificationOnly) continue;
    if (!await addressedTo(app, row, reader)) {
      // suggest_next is part of the reply. A conversation reader may see what was offered,
      // without the recipient's response, the card id or a way to act on their behalf.
      if (row.kind === "suggestion" && conversation && row.conversation_id === conversation.id && row.user_id === conversation.user_id
          && !context.handler && !context.askedBy && !context.answerPolicy) {
        asks.push({ kind: row.kind, question: row.question, options: JSON.parse(row.options) });
      }
      continue;
    }
    const { id, kind, question, options, status, approved, choice, answer, lapsed, lapsedAs, handler, ui } = toAsk(row, reader);
    asks.push({ id, kind, question, options, status, approved, choice, answer, lapsed, lapsedAs, handler,
      view: ui?.view, fields: ui?.fields && fieldsText(ui.fields) });
  }
  return { views, asks };
}
