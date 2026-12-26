import { maybe, seqEvery } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { one, setKv } from "../../../core/db.ts";
import { zonedParts } from "../../../core/util.ts";
import { inQuietHours } from "../../../kernel/asks/notify.ts";
import { workdaysSince } from "../../../kernel/runs/work-hours.ts";
import { askPeople, talkingHours } from "./ask-people.ts";
import { teamLineProgressItems } from "./line-overview.ts";
import { lineAskOn } from "./people.ts";
import { openSharedLines } from "./shared-lines.ts";
import { DAY } from "./team-line-results.ts";
import { lapseUnanswered } from "./unanswered.ts";

/** 这里的 `stalledDays` 是工作日。 */
type Candidate = Awaited<ReturnType<typeof teamLineProgressItems>>[number] & { lineId: string; spaceId: string; due: number };

function question(item: Candidate, at: number) {
  const days = Math.ceil((item.due - at) / DAY);
  const reason = item.due < at ? `已过期 ${Math.ceil((at - item.due) / DAY)} 天`
    : days <= 3 ? `还有 ${days} 天到期` : `已经 ${item.stalledDays} 个工作日没有新进展了`;
  return `「${item.title}」${reason}，现在到哪了？`;
}

/** 一天看一次。免打扰结束后的巡检只补看当时没法接收的人。 */
async function candidates(app: App, at: Date, day: string) {
  const now = at.getTime();
  const { stallDays } = app.config.work.teamLines;
  const out: Candidate[] = [];
  for (const line of await openSharedLines(app, Number.MAX_SAFE_INTEGER)) {
    const key = `team_line_review:${line.id}`;
    const value = (await one<{ value: string }>(app.db, "select value from kv where key = ?", key))?.value;
    const last: { day: string; quiet: string[] } | null = value ? JSON.parse(value) : null;
    const deferred = last?.day === day ? last.quiet : null;
    if (await maybe(deferred, (xs) => seqEvery(xs, user => inQuietHours(app, at, user))) || !await lineAskOn(app, line.id)) continue;
    const quiet = new Set<string>();
    for (const item of await teamLineProgressItems(app, line, now, stallDays)) {
      if (deferred && !deferred.includes(item.ownerId)) continue;
      const due = item.dueAt ? Date.parse(item.dueAt) : Infinity;
      const idle = await workdaysSince(app, item.lastProgressAt, now);
      if (idle <= stallDays && !(due <= now + 3 * DAY && idle >= 2)) continue;
      if (await inQuietHours(app, at, item.ownerId)) { quiet.add(item.ownerId); continue; }
      out.push({ ...item, lineId: line.id, spaceId: line.spaceId, due, stalledDays: idle > stallDays ? idle : 0 });
    }
    await setKv(app.db, key, JSON.stringify({ day, quiet: [...quiet] }));
  }
  // 几条线共用一个人的限额。
  return out.sort((a, b) => Number(b.due < now) - Number(a.due < now) || b.stalledDays - a.stalledDays || a.due - b.due);
}

export async function askTeamLines(app: App, runId: string) {
  const at = new Date(), now = at.getTime();
  if (!await talkingHours(app, at)) return;
  await lapseUnanswered(app, now);
  const pending = await candidates(app, at, zonedParts(at, app.config.timezone).date);
  if (!pending.length) return;
  const privately = app.config.work.teamLines.ask === "group-and-private";
  await askPeople(app, pending.map(i => ({
    itemId: i.id, title: i.title, userId: i.ownerId, spaceId: i.spaceId, lineId: i.lineId, chats: i.chatId ? [i.chatId] : [],
    question: question(i, now), key: i.lastProgressAt, lastProgressAt: i.lastProgressAt, privately,
  })), { at, runId });
}
