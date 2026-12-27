import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, iterate } from "../../../core/db.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { HttpError, json, now, zoneMidnight } from "../../../core/util.ts";
import { activeUser, canWrite, findUser } from "../../../core/users.ts";
import { can, isOwner } from "../../../kernel/identity/permissions.ts";
import { runReadScope, runUser } from "../../../kernel/identity/run-subjects.ts";
import { readableSourceQuery, sourceVisible } from "../../../kernel/identity/visibility.ts";
import { privateFilter } from "../../../kernel/identity/visibility/private.ts";
import { getSource } from "../../../context/sources/store.ts";
import { learningProgress, studyStats } from "../cards.ts";
import { getGoal, localClock, markFed, scheduledGoals, upsertGoal, type LearnGoal } from "../goals.ts";
import { createRun, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { agent } from "../../../kernel/agent/jobs/role.ts";

async function canStudy(app: App, userId: string, spaceId: string) {
  return activeUser(await findUser(app, userId)) && await can(app, userId, "sources.view", spaceId) && await canWrite(app, userId, spaceId);
}

async function learningAccount({ app, run }: RunContext) {
  const userId = await runUser(app, run.id);
  const { spaceId } = run;
  if (!spaceId || !await canStudy(app, userId, spaceId) || !(await runReadScope(app, run.id, [spaceId])).length)
    throw new HttpError(403, "这次运行不能在该空间出卡");
  return { userId, spaceId };
}

export async function tutor(ctx: RunContext) {
  const { userId, spaceId } = await learningAccount(ctx);
  const { sourceIds, focus } = ctx.run.input as { sourceIds: string[]; focus?: string };
  const list = await seqMap(sourceIds, async (id) => {
    const s = await getSource(ctx.app, id);
    if (s.spaceId !== spaceId || s.deletedAt || await sourceVisible(ctx.app, userId, s.id) !== true) throw new HttpError(404, "学习材料不存在或不可读");
    return `- ${s.id} ${s.uri}「${s.title}」`;
  });
  const r = await agent(ctx, "tutor", spaceId, `材料：\n${list.join("\n")}${focus ? `\n\n学习重点：${focus}` : ""}`, [spaceId], [spaceId]);
  return { summary: r.text.trim() };
}

/** A failed first feed must not lose the oldest day when the next day's job starts. */
async function feedSince(app: App, goal: LearnGoal, through: string) {
  if (goal.lastFedAt) return goal.lastFedAt;
  let first = through;
  for await (const r of iterate<{ input: string; status: string; started_at: string | null; created_at: string }>(app.db,
    `select input, status, started_at, created_at from runs where user_id=? and kind='learn-feed' and space_id=?
      and status in ('failed','done') and created_at >= ? order by created_at desc`, goal.userId, goal.spaceId, goal.createdAt)) {
    if (json<{ goalId?: string }>(r.input, {}).goalId !== goal.id) continue;
    if (r.status === "done") break;
    first = r.started_at ?? r.created_at;
  }
  return new Date(Date.parse(first) - 7 * 86400_000).toISOString();
}

/**
 * Daily feed for a learning goal: new cards from material that arrived in the
 * goal's space since the last feed, plus another angle on cards that keep
 * being forgotten.
 */
export async function feedGoal(ctx: RunContext) {
  const { goalId } = ctx.run.input as { goalId: string };
  const { userId, spaceId } = await learningAccount(ctx);
  const g = await getGoal(ctx.app, goalId);
  if (g.userId !== userId || g.spaceId !== spaceId || g.status !== "active") throw new HttpError(409, "学习目标已停用或不属于这次运行");
  if (g.dailyNew === 0) return { quiet: true, summary: "这个目标只提醒复习" };
  const through = now();
  if (g.lastFedAt && localClock(ctx.app, g.lastFedAt).date === localClock(ctx.app, through).date)
    return { quiet: true, summary: "今天已出过卡" };
  const visible = await isOwner(ctx.app, userId) ? null : await readableSourceQuery(ctx.app, userId, spaceId);
  const own = await privateFilter(ctx.app, userId, "sources");
  const since = await feedSince(ctx.app, g, through);
  const fresh = await all<{ id: string; uri: string; title: string; kind: string }>(
    ctx.app.db,
    `select id, uri, title, kind from sources where space_id = ? and updated_at > ? and updated_at <= ? and deleted_at is null and kind != 'conversation'
      and ${own.sql} ${visible ? `and id in (${visible.sql})` : ""} order by updated_at desc limit 20`,
    spaceId, since, through, ...own.params, ...(visible?.params ?? []),
  );
  const p = await learningProgress(ctx.app, { goalId: g.id, userId: g.userId });
  if (!fresh.length && !p.weak.length) {
    await markFed(ctx.app, g, through);
    return { quiet: true, summary: "没有新材料，也没有反复忘记的卡" };
  }
  const task = [
    `学习目标 ${g.id}：${g.title}${g.detail ? `\n${g.detail}` : ""}`,
    `今天最多新建 ${g.dailyNew} 张卡片，create_card 时带 goal=${g.id}。`,
    fresh.length ? `上次出卡以来新进入的材料：\n${fresh.map((s) => `- ${s.id} ${s.uri}「${s.title}」(${s.kind})`).join("\n")}` : "没有新材料。",
    p.weak.length ? `反复忘记的卡（可以换个角度、补例句或拆成更小的卡，不要重复原卡）：\n${p.weak.map((w) => `- ${w.front}（忘了 ${w.lapses} 次）`).join("\n")}` : "",
    `近 30 天：复习 ${p.reviews} 次，记住率 ${p.recall === null ? "—" : Math.round(p.recall * 100) + "%"}。`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const r = await agent(ctx, "tutor", spaceId, task, [spaceId], [spaceId]);
  ctx.signal.throwIfAborted();
  await markFed(ctx.app, g, through);
  return { summary: r.text.trim() };
}

// Failed attempts keep their unread materials for tomorrow without retrying every 15 minutes.
async function attemptedFeeds(app: App, midnight: Date) {
  const attempts = await all<{ input: string; space_id: string }>(app.db,
    `select input, space_id from runs where kind='learn-feed' and
      (status in ('queued','running') or (status='failed' and created_at >= ?))`,
    midnight.toISOString());
  return new Set(attempts.map(r => `${json<{ goalId?: string }>(r.input, {}).goalId}:${r.space_id}`));
}

/** Every 15 minutes: feed goals once a day, remind at each goal's time when cards are due. */
export async function learningTick(app: App) {
  const goals = await scheduledGoals(app);
  if (!goals.length) return;
  const clock = localClock(app);
  const midnight = zoneMidnight(clock.date, app.config.timezone);
  let attempted: Set<string> | undefined;
  for (const g of goals) {
    if (!await canStudy(app, g.userId, g.spaceId)) continue;
    const fedToday = g.lastFedAt && localClock(app, g.lastFedAt).date === clock.date;
    const [h, m] = g.remindAt.split(":").map(Number);
    const remindMin = h * 60 + m;
    if (!(h >= 0 && h <= 23 && m >= 0 && m <= 59)) continue;
    // Feed a couple of hours before the reminder so new cards are ready.
    if (g.dailyNew > 0 && !fedToday && clock.minutes >= Math.max(0, remindMin - 120)) {
      attempted ??= await attemptedFeeds(app, midnight);
      if (!attempted.has(`${g.id}:${g.spaceId}`))
        await createRun(app, { kind: "learn-feed", spaceId: g.spaceId, title: `学习出卡：${g.title}`, input: { goalId: g.id }, userId: g.userId });
    }
    const last = g.lastRemindedAt && localClock(app, g.lastRemindedAt);
    if (last && last.date === clock.date) continue;
    if (clock.minutes < remindMin) {
      // The default schedule jumps from 23:57 to 00:12. Give the previous evening one tick.
      if (clock.minutes + 1440 - remindMin >= 15 || Date.parse(g.createdAt) >= midnight.getTime()) continue;
      if (last && last.date === localClock(app, new Date(midnight.getTime() - 1)).date && last.minutes >= remindMin) continue;
    }
    const s = await studyStats(app, { goalId: g.id, userId: g.userId });
    // The first tick after a restart can be both the feed and the reminder.
    if (!s.due && g.dailyNew > 0 && !fedToday) continue;
    await upsertGoal(app, g.id, { userId: g.userId, lastRemindedAt: now() });
    if (s.due)
      await notify(app, {
        title: `该复习了：${g.title}`,
        body: `${s.due} 张卡到期（今天已复习 ${s.reviewedToday} 张）。在聊天里发 /review 开始，或打开“学习”页。`,
        link: "#/learn",
        userId: g.userId,
      });
  }
}
