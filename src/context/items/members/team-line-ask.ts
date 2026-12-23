import type { App } from "../../../core/app.ts";
import { all, one, setKv } from "../../../core/db.ts";
import { activeUser, findUser, nameForOthers } from "../../../core/users.ts";
import { truncate, zoneMidnight, zonedParts } from "../../../core/util.ts";
import { addRunEvent } from "../../../kernel/agent/runs/events.ts";
import { lapseAsk } from "../../../kernel/asks/asks.ts";
import { inQuietHours, notify } from "../../../kernel/asks/notify.ts";
import type { SentRef } from "../../../kernel/channels/contract.ts";
import { channelOf, sendTo } from "../../../kernel/channels/registry.ts";
import { selfAssist } from "../../../kernel/identity/member-assist.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { workdayHour, workdaysSince } from "../../../kernel/runs/work-hours.ts";
import { itemPushOn } from "../item-push.ts";
import { teamLineProgressItems } from "./line-overview.ts";
import { createProgressAsk, unableSince } from "./member-progress.ts";
import { lineAskOn, linePeople, sharedLine } from "./people.ts";
import { openSharedLines, seenBy } from "./shared-lines.ts";
import { DAY, NO_ANSWER, progressQuestions } from "./team-line-results.ts";

/** 只在工作日的这几个钟点问（docs/v2/loops/team-tracking.md 5.3），工作日按设置里默认的工作时间口径和节假日表。 */
const ASK_FROM = 10, ASK_UNTIL = 19;
/** 问出去满这么多个工作日没人回答，就不再问，告诉线的主人。 */
const ANSWER_WORKDAYS = 2;

/** 这里的 `stalledDays` 是工作日。 */
type Candidate = ReturnType<typeof teamLineProgressItems>[number] & { lineId: string; due: number };
type Group = { chatId: string; mention: (text: string) => string; items: Candidate[] };

function question(item: Candidate, at: number) {
  const days = Math.ceil((item.due - at) / DAY);
  const reason = item.due < at ? `已过期 ${Math.ceil((at - item.due) / DAY)} 天`
    : days <= 3 ? `还有 ${days} 天到期` : `已经 ${item.stalledDays} 个工作日没有新进展了`;
  return `「${item.title}」${reason}，现在到哪了？`;
}

// 同一群消息按事项各留一条提问。私聊由原来的提问卡送达，群里已经问过的只登记；`quiet` 的只留在网页和他的每日事项卡上。
function record(app: App, runId: string, item: Candidate, at: number, group: SentRef | null, quiet = false) {
  const askId = createProgressAsk(app, item.id, item.ownerId, question(item, at), {
    teamLineId: item.lineId, fromRun: runId, title: item.title,
    ...group ? { noCard: true, group } : quiet ? { noCard: true } : {},
  });
  const data = { lineId: item.lineId, itemId: item.id, userId: item.ownerId, askId, runId, group };
  audit(app, `line:${item.lineId}`, "team-line.ask", item.ownerId, data);
  addRunEvent(app, runId, "team-line.ask", data);
}

/** 一天看一次。免打扰结束后的巡检只补看当时没法接收的人。 */
function candidates(app: App, at: Date, day: string) {
  const now = at.getTime();
  const { stallDays } = app.config.work.teamLines;
  const out: Candidate[] = [];
  for (const line of openSharedLines(app, Number.MAX_SAFE_INTEGER)) {
    const key = `team_line_review:${line.id}`;
    const value = one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value;
    const last: { day: string; quiet: string[] } | null = value ? JSON.parse(value) : null;
    const deferred = last?.day === day ? last.quiet : null;
    if (deferred?.every(user => inQuietHours(app, at, user)) || !lineAskOn(app, line.id)) continue;
    const quiet = new Set<string>();
    for (const item of teamLineProgressItems(app, line, now, stallDays)) {
      if (deferred && !deferred.includes(item.ownerId)) continue;
      const due = item.dueAt ? Date.parse(item.dueAt) : Infinity;
      const idle = workdaysSince(app, item.lastProgressAt, now);
      if (idle <= stallDays && !(due <= now + 3 * DAY && idle >= 2)) continue;
      if (inQuietHours(app, at, item.ownerId)) { quiet.add(item.ownerId); continue; }
      out.push({ ...item, lineId: line.id, due, stalledDays: idle > stallDays ? idle : 0 });
    }
    setKv(app.db, key, JSON.stringify({ day, quiet: [...quiet] }));
  }
  // 几条线共用一个人的限额。
  return out.sort((a, b) => Number(b.due < now) - Number(a.due < now) || b.stalledDays - a.stalledDays || a.due - b.due);
}

/**
 * 没人回答的提问作废，每条线合并成一条，私下告诉线的主人和代理负责人。问出去以后有了进展、已经结束的不说，
 * 他自己没回答的也不说；他读不到的事只写件数。
 */
async function lapseUnanswered(app: App, now: number) {
  const lines = new Map<string, Map<string, { title: string; userId: string; at: string }>>();
  for (const r of all<{ id: string; user_id: string; created_at: string; context: string }>(app.db,
    "select id,user_id,created_at,context from asks where status='pending' and run_id is null and context is not null and created_at <= ?",
    new Date(now - DAY).toISOString())) {
    const { teamLineId, progressItem, title } = JSON.parse(r.context);
    if (!teamLineId || workdaysSince(app, r.created_at, now) < ANSWER_WORKDAYS) continue;
    if (!lapseAsk(app, r.id, `${ANSWER_WORKDAYS} 个工作日没有回答`, NO_ANSWER)) continue;
    lines.set(teamLineId, (lines.get(teamLineId) ?? new Map()).set(progressItem, { title, userId: r.user_id, at: r.created_at }));
  }
  for (const [id, items] of lines) {
    const line = sharedLine(app, id);
    if (!line) continue;
    const progress = new Map(teamLineProgressItems(app, line, now, app.config.work.teamLines.stallDays).map(i => [i.id, i.lastProgressAt]));
    for (const [itemId, { at }] of items) {
      const last = progress.get(itemId);
      if (!last || last > at) items.delete(itemId);
    }
    for (const p of linePeople(app, id).filter(p => p.owner || p.steward)) {
      const sees = await seenBy(app, p.userId, id);
      const byPerson = new Map<string, { titles: string[]; hidden: number }>();
      let count = 0;
      for (const [itemId, { title, userId }] of items) {
        if (userId === p.userId) continue;
        const theirs = byPerson.get(userId) ?? { titles: [], hidden: 0 };
        if (!sees || sees.has(itemId)) theirs.titles.push(`「${truncate(title, 40)}」`);
        else theirs.hidden++;
        byPerson.set(userId, theirs);
        count++;
      }
      if (!count) continue;
      const rows = [...byPerson].map(([userId, { titles, hidden }]) =>
        `- ${nameForOthers(app, userId)}：${[titles.join(""), hidden ? `${hidden} 件你读不到内容的事` : ""].filter(Boolean).join("，还有 ")}`);
      notify(app, {
        userId: p.userId, entity: "item", plain: true, link: `#/work/${id}`,
        title: `「${truncate(line.title, 30)}」有 ${count} 件事问了进度没人回答`,
        body: `${rows.join("\n")}\n\n问出去 ${ANSWER_WORKDAYS} 个工作日了。有新进展之前不再问同一件事，可以直接找他。`,
      });
    }
  }
}

export async function askTeamLines(app: App, runId: string) {
  const at = new Date(), now = at.getTime();
  const hour = workdayHour(app, at);
  if (hour === null || hour < ASK_FROM || hour >= ASK_UNTIL) return;
  await lapseUnanswered(app, now);
  const { date } = zonedParts(at, app.config.timezone);
  const pending = candidates(app, at, date);
  if (!pending.length) return;
  const { ask, repeatDays, perPersonDay } = app.config.work.teamLines;
  const midnight = zoneMidnight(date, app.config.timezone).toISOString();
  const recent = new Set<string>(), ignored = new Map<string, string>(), counts = new Map<string, number>();
  // 往前看到这些事最早的那次进展，至少够数出 repeatDays 个工作日。
  const since = Math.min(now - (2 * repeatDays + 14) * DAY, ...pending.map(i => Date.parse(i.lastProgressAt)));
  for (const q of progressQuestions(app, since, now + 1)) {
    if ((q.context.teamLineId && q.status === "pending") || workdaysSince(app, q.created_at, now) < repeatDays) recent.add(q.context.progressItem);
    // 新的在前，留最近一次。
    if (q.context.lapsedAs === NO_ANSWER && !ignored.has(q.context.progressItem)) ignored.set(q.context.progressItem, q.created_at);
    if (q.context.teamLineId && q.created_at >= midnight) counts.set(q.user_id, (counts.get(q.user_id) ?? 0) + 1);
  }
  const bot = channelOf(app, "lark");
  const groups = new Map<string, Group | null>();
  for (const item of pending) {
    const { chatId, ownerId, id } = item;
    const count = counts.get(ownerId) ?? 0;
    if (recent.has(id) || unableSince(app, id, ownerId, now)) continue;
    // 问过没人回答、之后也没有进展的，已经告诉线的主人了，不再问。
    if ((ignored.get(id) ?? "") > item.lastProgressAt) continue;
    const member = findUser(app, ownerId);
    if (!activeUser(member) || member.kind !== "person" || member.role === "observer") continue;
    const key = `${ownerId}:${chatId}`;
    const quiet = selfAssist(app, ownerId).groupAsk === false;
    if (chatId && !quiet && !groups.has(key)) {
      // 群成员名单读不到（权限受限、接口报错）按“没处问”算，不让一个群打断这一轮。
      const mention = await bot?.groupMention?.(chatId, ownerId).catch(() => null);
      groups.set(key, mention ? { chatId, mention, items: [] } : null);
    }
    const group = quiet ? null : groups.get(key);
    if (!group && !quiet && !(ask === "group-and-private" && itemPushOn(app, ownerId) && bot?.direct(ownerId))) {
      addRunEvent(app, runId, "team-line.no-chat", { lineId: item.lineId, itemId: id, userId: ownerId });
      continue;
    }
    if (count >= perPersonDay) continue;
    if (group) group.items.push(item);
    else record(app, runId, item, now, null, quiet);
    counts.set(ownerId, count + 1);
  }
  for (const group of groups.values()) {
    if (!group?.items.length) continue;
    const text = group.items.map(i => question(i, now)).join("\n") + (group.items.length > 1 ? "\n" : "") + "直接回复这条消息就行。";
    const sent = await sendTo(app, { channel: "lark", chatId: group.chatId, kind: "group" }, group.mention(text), { plain: true, runId });
    if (sent) for (const item of group.items) record(app, runId, item, now, sent);
  }
}
