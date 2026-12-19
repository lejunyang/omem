import type { App } from "../../../core/app.ts";
import { all, one, setKv } from "../../../core/db.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { zoneMidnight, zonedParts } from "../../../core/util.ts";
import { addRunEvent } from "../../../kernel/agent/runs/events.ts";
import { lapseAsk } from "../../../kernel/asks/asks.ts";
import { inQuietHours } from "../../../kernel/asks/notify.ts";
import type { SentRef } from "../../../kernel/channels/contract.ts";
import { channelOf, sendTo } from "../../../kernel/channels/registry.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { itemPushOn } from "../item-push.ts";
import { teamLineProgressItems } from "./line-overview.ts";
import { createProgressAsk, unableSince } from "./member-progress.ts";
import { lineAskOn } from "./people.ts";
import { openSharedLines } from "./shared-lines.ts";
import { DAY, NO_ANSWER, progressQuestions } from "./team-line-results.ts";

type Candidate = ReturnType<typeof teamLineProgressItems>[number] & { lineId: string; due: number };
type Group = { chatId: string; mention: (text: string) => string; items: Candidate[] };

function question(item: Candidate, at: number) {
  const days = Math.ceil((item.due - at) / DAY);
  const reason = item.due < at ? `已过期 ${Math.ceil((at - item.due) / DAY)} 天`
    : days <= 3 ? `还有 ${days} 天到期` : `已经 ${item.stalledDays} 天没有新进展了`;
  return `「${item.title}」${reason}，现在到哪了？`;
}

// 同一群消息按事项各留一条提问。私聊由原来的提问卡送达，群里已经问过的只登记。
function record(app: App, runId: string, item: Candidate, at: number, group: SentRef | null) {
  const askId = createProgressAsk(app, item.id, item.ownerId, question(item, at), {
    teamLineId: item.lineId, fromRun: runId, title: item.title,
    ...group ? { noCard: true, group } : {},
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
      if (!item.stalledDays && !(due <= now + 3 * DAY && now - Date.parse(item.lastProgressAt) >= 2 * DAY)) continue;
      if (inQuietHours(app, at, item.ownerId)) { quiet.add(item.ownerId); continue; }
      out.push({ ...item, lineId: line.id, due });
    }
    setKv(app.db, key, JSON.stringify({ day, quiet: [...quiet] }));
  }
  // 几条线共用一个人的限额。
  return out.sort((a, b) => Number(b.due < now) - Number(a.due < now) || b.stalledDays - a.stalledDays || a.due - b.due);
}

export async function askTeamLines(app: App, runId: string) {
  const at = new Date(), now = at.getTime();
  for (const r of all<{ id: string; context: string }>(app.db,
    "select id,context from asks where status='pending' and run_id is null and context is not null and created_at <= ?",
    new Date(now - 3 * DAY).toISOString())) {
    if (JSON.parse(r.context).teamLineId) lapseAsk(app, r.id, "3 天没有回答", NO_ANSWER);
  }
  const { date } = zonedParts(at, app.config.timezone);
  const pending = candidates(app, at, date);
  if (!pending.length) return;
  const { ask, repeatDays, perPersonDay } = app.config.work.teamLines;
  const midnight = zoneMidnight(date, app.config.timezone).toISOString();
  const recent = new Set<string>(), counts = new Map<string, number>();
  for (const q of progressQuestions(app, now - repeatDays * DAY + 1, now + 1)) {
    recent.add(q.context.progressItem);
    if (q.context.teamLineId && q.created_at >= midnight) counts.set(q.user_id, (counts.get(q.user_id) ?? 0) + 1);
  }
  const bot = channelOf(app, "lark");
  const groups = new Map<string, Group | null>();
  for (const item of pending) {
    const { chatId, ownerId, id } = item;
    const count = counts.get(ownerId) ?? 0;
    if (recent.has(id) || unableSince(app, id, ownerId, now)) continue;
    const member = findUser(app, ownerId);
    if (!activeUser(member) || member.kind !== "person" || member.role === "observer") continue;
    const key = `${ownerId}:${chatId}`;
    if (chatId && !groups.has(key)) {
      // 群成员名单读不到（权限受限、接口报错）按“没处问”算，不让一个群打断这一轮。
      const mention = await bot?.groupMention?.(chatId, ownerId).catch(() => null);
      groups.set(key, mention ? { chatId, mention, items: [] } : null);
    }
    const group = groups.get(key);
    if (!group && !(ask === "group-and-private" && itemPushOn(app, ownerId) && bot?.direct(ownerId))) {
      addRunEvent(app, runId, "team-line.no-chat", { lineId: item.lineId, itemId: id, userId: ownerId });
      continue;
    }
    if (count >= perPersonDay) continue;
    if (group) group.items.push(item);
    else record(app, runId, item, now, null);
    counts.set(ownerId, count + 1);
  }
  for (const group of groups.values()) {
    if (!group?.items.length) continue;
    const text = group.items.map(i => question(i, now)).join("\n") + (group.items.length > 1 ? "\n" : "") + "直接回复这条消息就行。";
    const sent = await sendTo(app, { channel: "lark", chatId: group.chatId, kind: "group" }, group.mention(text), { plain: true, runId });
    if (sent) for (const item of group.items) record(app, runId, item, now, sent);
  }
}
