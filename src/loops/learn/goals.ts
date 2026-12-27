import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { HttpError, newId, now, zonedParts } from "../../core/util.ts";
import { learningProgress, studyStats } from "./cards.ts";

/**
 * A learning goal ("英语口语：工作中开会和写邮件"): which space holds its
 * material, how many new cards a day, and when to be reminded. The daily
 * learning job feeds new cards from fresh material, and reminds at the chosen
 * time when cards are due; reviews update the goal's progress.
 */
export type LearnGoal = {
  id: string;
  userId: string;
  spaceId: string;
  title: string;
  detail: string;
  dailyNew: number;
  remindAt: string;
  status: "active" | "paused" | "done";
  createdAt: string;
  updatedAt: string;
  lastFedAt: string | null;
  lastRemindedAt: string | null;
};
type Row = {
  id: string;
  user_id: string;
  space_id: string;
  title: string;
  detail: string;
  daily_new: number;
  remind_at: string;
  status: string;
  created_at: string;
  updated_at: string;
  last_fed_at: string | null;
  last_reminded_at: string | null;
};
const toGoal = (r: Row): LearnGoal => ({
  id: r.id,
  userId: r.user_id,
  spaceId: r.space_id,
  title: r.title,
  detail: r.detail,
  dailyNew: r.daily_new,
  remindAt: r.remind_at,
  status: r.status as LearnGoal["status"],
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastFedAt: r.last_fed_at,
  lastRemindedAt: r.last_reminded_at,
});

export async function getGoal(app: App, id: string) {
  const r = await one<Row>(app.db, "select * from learn_goals where id = ?", id);
  if (!r) throw new HttpError(404, `学习目标不存在：${id}`);
  return toGoal(r);
}

export async function listGoals(app: App, userId: string) {
  return (await all<Row>(app.db, "select * from learn_goals where user_id = ? order by created_at", userId)).map(toGoal);
}

/** Only the scheduler iterates over other users' goals. Each runs under its own account. */
export async function scheduledGoals(app: App) {
  return (await all<Row>(app.db, "select * from learn_goals where status = 'active' order by created_at")).map(toGoal);
}

export async function upsertGoal(app: App, id: string | undefined, input: Partial<Omit<LearnGoal, "id" | "createdAt" | "updatedAt">> & { userId: string }) {
  if (!input.userId?.trim()) throw new HttpError(400, "学习目标需要指定用户");
  if (input.remindAt !== undefined && !/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(input.remindAt)) throw new HttpError(400, "提醒时间写成 HH:MM，范围 00:00–23:59");
  if (input.dailyNew !== undefined && (!Number.isInteger(input.dailyNew) || input.dailyNew < 0 || input.dailyNew > 100)) throw new HttpError(400, "每天新卡数应是 0 到 100 的整数");
  const at = now();
  if (!id) {
    if (!input.title || !input.spaceId) throw new HttpError(400, "学习目标需要标题和空间");
    const gid = newId("g");
    await run(
      app.db,
      "insert into learn_goals(id,user_id,space_id,title,detail,daily_new,remind_at,status,created_at,updated_at) values(?,?,?,?,?,?,?,?,?,?)",
      gid,
      input.userId,
      input.spaceId,
      input.title,
      input.detail ?? "",
      input.dailyNew ?? 10,
      input.remindAt ?? "20:30",
      input.status ?? "active",
      at,
      at,
    );
    return getGoal(app, gid);
  }
  const g = await getGoal(app, id);
  if (g.userId !== input.userId) throw new HttpError(404, "学习目标不存在");
  const n = { ...g, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as LearnGoal;
  if (n.spaceId !== g.spaceId) {
    n.lastFedAt = null;
    n.lastRemindedAt = null;
  }
  await run(
    app.db,
    "update learn_goals set space_id=?, title=?, detail=?, daily_new=?, remind_at=?, status=?, updated_at=?, last_fed_at=?, last_reminded_at=? where id=?",
    n.spaceId,
    n.title,
    n.detail,
    n.dailyNew,
    n.remindAt,
    n.status,
    at,
    n.lastFedAt,
    n.lastRemindedAt,
    id,
  );
  return getGoal(app, id);
}

/** Only mark the materials read once the tutor succeeds, and only in the original space. */
export async function markFed(app: App, goal: LearnGoal, through: string) {
  await run(app.db, `update learn_goals set last_fed_at=?, updated_at=?
    where id=? and user_id=? and space_id=? and status='active' and daily_new>0 and (last_fed_at is null or last_fed_at < ?)`,
    through, now(), goal.id, goal.userId, goal.spaceId, through);
}

/** Local date (YYYY-MM-DD) and minutes since midnight in the configured time zone. */
export function localClock(app: App, d: string | Date = new Date()) {
  const { date, hour, minute } = zonedParts(d, app.config.timezone);
  return { date, minutes: hour * 60 + minute };
}

export async function goalSummary(app: App, g: LearnGoal) {
  const stats = await studyStats(app, { goalId: g.id, userId: g.userId });
  const p = await learningProgress(app, { goalId: g.id, userId: g.userId });
  return {
    ...g,
    stats,
    progress: p,
    text: `${g.title}：${stats.total} 张卡（${p.mature} 张已掌握），${stats.due} 张到期；近 30 天复习 ${p.reviews} 次，记住率 ${p.recall === null ? "—" : Math.round(p.recall * 100) + "%"}，连续 ${p.streak} 天${p.weak.length ? `；反复忘：${p.weak.slice(0, 5).map((w) => w.front.slice(0, 20)).join("、")}` : ""}`,
  };
}
