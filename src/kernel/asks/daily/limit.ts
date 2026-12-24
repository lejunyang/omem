import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { findUser } from "../../../core/users.ts";
import { zonedParts, zoneMidnight } from "../../../core/util.ts";
import type { Notification } from "../notify.ts";

/**
 * 每人每天直接推送的条数有上限（`notify.perDay`，成员能改自己的）：到数以后的并进下一次汇总，一条不丢。
 * 产生的那天算数，按写进通知时记的 `daily` 数；渠道决定不推的（已读过、免提醒规则拦下的）不占数。
 */
export const dailyLimit = (app: App, userId: string) => findUser(app, userId)?.settings.assist?.noticesPerDay ?? app.config.notify.perDay;

/**
 * 算不算进上限：要他回答、审批、授权的，紧急的，到点的提醒，早上的卡和汇总本身，改已经发出的那张卡（`edits`），
 * 他正等着的（`waited`：对话里要的结果、有人直接找他的）都不算，也不会被攒下。
 */
export const countsDaily = (n: Notification, x: { edits: boolean; waited?: boolean }) => !(x.edits || x.waited || n.askId || n.need === "decide" || n.need === "act" || n.tone === "warning" && !n.plain
  || n.urgency === "urgent" || n.urgency === "silent" || n.scheduled || n.digest || n.bundle);

/** 今天直接推送的已经到数。没有设汇总时点就没有地方攒，不限。 */
export function dailyFull(app: App, userId: string) {
  const limit = dailyLimit(app, userId);
  if (!limit || !app.config.notify.laterTimes.length) return false;
  const today = zoneMidnight(zonedParts(new Date(), app.config.timezone).date, app.config.timezone).toISOString();
  return one<{ n: number }>(app.db, "select count(*) n from notifications where user_id = ? and at >= ? and json_extract(context, '$.daily') = 'direct' and json_extract(context, '$.quiet') is null", userId, today)!.n >= limit;
}

/** 汇总里说明有几条是因为到数才放进来的。 */
export const dailyNote = (list: Pick<Notification, "daily">[]) => {
  const n = list.filter((x) => x.daily === "over").length;
  return n ? `其中 ${n} 条是因为当天直接提醒你的已经到上限，才放到这里。` : "";
};
