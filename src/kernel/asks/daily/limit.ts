import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { findUser } from "../../../core/users.ts";
import { zonedParts, zoneMidnight } from "../../../core/util.ts";
import type { Notification } from "../notify.ts";

/**
 * 每人每天直接推送的条数有上限（`notify.perDay`，成员能改自己的）：到数以后的并进下一次汇总，一条不丢。
 * 产生的那天算数，按写进通知时记的 `daily`（direct 算数，over 到数了攒下，free 不算也不受限）数；渠道决定不推的（已读过、免提醒规则拦下的）不占数。
 */
export const dailyLimit = async (app: App, userId: string) => (await findUser(app, userId))?.settings.assist?.noticesPerDay ?? app.config.notify.perDay;

/**
 * 算不算进上限：要他回答、审批、授权的，警告（omem 自己出了问题、等不到 AI），紧急的，到点的提醒，早上的卡，和他正等着的（`waited`：对话里要的结果、有人直接找他的）
 * 不算，也不会被攒下。改已经发出的那张卡不是新的一条，到不了这里。
 */
export const countsDaily = (n: Notification, waited = false) =>
  !(waited || n.askId || n.need === "decide" || n.need === "act" || n.tone === "warning" || n.urgency === "urgent" || n.scheduled || n.digest);

/** 今天直接推送的已经到数。没有设汇总时点就没有地方攒，不限。 */
export async function dailyFull(app: App, userId: string) {
  const limit = await dailyLimit(app, userId);
  if (!limit || !app.config.notify.laterTimes.length) return false;
  const today = zoneMidnight(zonedParts(new Date(), app.config.timezone).date, app.config.timezone).toISOString();
  return (await one<{ n: number }>(app.db, "select count(*) n from notifications where user_id = ? and at >= ? and json_extract(context, '$.daily') = 'direct' and json_extract(context, '$.quiet') is null", userId, today))!.n >= limit;
}

/** 汇总里说明有几条是因为到数才放进来的。 */
export const dailyNote = (list: Pick<Notification, "daily">[]) => {
  const n = list.filter((x) => x.daily === "over").length;
  return n ? `其中 ${n} 条是因为当天直接提醒你的已经到上限，才放到这里。` : "";
};
