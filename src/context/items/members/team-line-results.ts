import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import type { SentRef } from "../../../kernel/channels/contract.ts";
import { PROGRESS_HANDLER } from "./member-progress.ts";

export const DAY = 86_400_000;
export const NO_ANSWER = "没回答";

type ProgressContext = {
  handler: string;
  progressItem: string;
  teamLineId?: string;
  /** 团队跟踪在这个空间里推进的、没有挂在线上的事（tracking/push/）。 */
  nudge?: string;
  /** 给人看过再发的那一条（tracking/push/posts.ts）。 */
  post?: string;
  /** 巡检问的；推进问的没有运行，是空的。 */
  fromRun: string;
  title: string;
  /** 群里问的和只留在网页上的都有；没有 `group` 的是后一种。 */
  noCard?: boolean;
  group?: SentRef;
  replyId?: string;
  replyAt?: string;
  decision?: string;
  lapsedAs?: string;
};

// 成员提问属于收件人，巡检运行只记在 context.fromRun。用 asks_pending 的状态、时间缩小范围。
export async function progressQuestions(app: App, since: number, until: number, userId?: string, includeOutstanding = false) {
  return (await all<{ id: string; user_id: string; created_at: string; status: string; answered_at: string | null; choice: number | null; question: string; context: string }>(app.db,
    `select id,user_id,created_at,status,answered_at,choice,question,context from asks
     where status in ('pending','answered','cancelled') and created_at < ?
       and (created_at >= ? or (?=1 and (status='pending' or answered_at>=?)))
       and run_id is null and kind = 'question' and context like '%member-progress%' and user_id = coalesce(?,user_id)
     order by created_at desc`, new Date(until).toISOString(), new Date(since).toISOString(), Number(includeOutstanding), new Date(since).toISOString(), userId ?? null))
    .flatMap(row => {
      const context = JSON.parse(row.context) as ProgressContext;
      return context.handler === PROGRESS_HANDLER ? [{ ...row, context }] : [];
    });
}

/** 同一段时间的提问按事项逐次计，找不到群且未能私聊的事项去重。 */
export async function teamLineResults(app: App, since: number, until: number, include: (lineId: string, itemId: string, runId: string) => boolean) {
  type Result = { runId: string; itemId: string; at: string };
  const asked: Result[] = [], answered: Result[] = [], unanswered: Result[] = [];
  const missing = new Map<string, Result>();
  for (const { context: c, status, created_at } of await progressQuestions(app, since, until)) {
    if (!c.teamLineId || !include(c.teamLineId, c.progressItem, c.fromRun)) continue;
    const result = { runId: c.fromRun, itemId: c.progressItem, at: created_at };
    asked.push(result);
    if (status === "answered") answered.push(result);
    if (c.lapsedAs === NO_ANSWER) unanswered.push(result);
  }
  for (const row of await all<{ run_id: string; at: string; data: string }>(app.db,
    `select e.run_id,e.at,e.data from runs r join run_events e on e.run_id = r.id
     where r.kind = 'heartbeat' and r.created_at >= ? and r.created_at < ? and e.type = 'team-line.no-chat'`,
    new Date(since).toISOString(), new Date(until).toISOString())) {
    const { lineId, itemId } = JSON.parse(row.data);
    if (include(lineId, itemId, row.run_id)) missing.set(itemId, { runId: row.run_id, itemId, at: row.at });
  }
  return { asked, answered, unanswered, noChat: [...missing.values()] };
}

export async function teamLineAskCounts(app: App, lineId: string, items: Set<string>, now: number) {
  const r = await teamLineResults(app, now - 7 * DAY, now + 1, (line, item) => line === lineId && items.has(item));
  return { asked: r.asked.length, answered: r.answered.length, unanswered: r.unanswered.length, noChat: r.noChat.length };
}
