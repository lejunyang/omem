import type { App } from "../../../core/app.ts";
import { withinTx } from "../../../core/db.ts";
import { grantPmo, lapsePmoDecisions } from "./pmo.ts";
import { findSpace, getSpace, updateSpace } from "../../../core/spaces.ts";
import { findUser } from "../../../core/users.ts";
import { HttpError, sameJson } from "../../../core/util.ts";
import { audit, isOwner } from "../../../kernel/identity/permissions.ts";
import { noteSwitches } from "./push/here.ts";
import { mergePush, SWITCHES } from "./push/schema.ts";
import { fillTracking, normalizeTracking, type Tracking, type TrackingPatch } from "./schema.ts";
import { requireFlows, tierListsFor } from "./tiers.ts";

/**
 * 团队跟踪设置（docs/v2/loops/team-tracking.md 第 7 节），空间设置的 `tracking` 一块：看板分几列、外部账号是哪位成员、推送到哪个群、自动进需求群、什么情况给提醒、往群里发什么。
 * 来源订阅带着游标和错误，存在 item_provider_targets。
 */
export async function trackingOf(app: App, spaceId: string): Promise<Tracking> {
  return fillTracking((await findSpace(app, spaceId))?.settings.tracking as TrackingPatch | undefined ?? {});
}

/** 改设置，只动给出的几块；审计里留改动前后的样子。能不能用实例主人的身份拉机器人、推送由谁确认，只有他自己能改。 */
export async function saveTracking(app: App, spaceId: string, by: string, patch: TrackingPatch) {
  return withinTx(app.db, () => applyTracking(app, spaceId, by, patch));
}

async function applyTracking(app: App, spaceId: string, by: string, patch: TrackingPatch) {
  const before = await trackingOf(app, spaceId);
  const holders = (patch.roles ?? []).flatMap(r => typeof r.who === "string" ? [r.who] : Object.values(r.who));
  for (const id of new Set([...Object.values(patch.people ?? {}).flatMap(accounts => Object.values(accounts)), ...holders]))
    if (!await findUser(app, id)) throw new HttpError(400, `没有这位成员：${id}`);
  const after = normalizeTracking({ ...before, ...patch, join: { ...before.join, ...patch.join }, push: mergePush(before.push, patch.push ?? {}) });
  if (patch.pmo !== undefined) after.pmo = await grantPmo(app, spaceId, by, before.pmo, patch.pmo);
  if (after.join.asOwner !== before.join.asOwner && !await isOwner(app, by)) throw new HttpError(403, "能不能用主人的身份拉机器人，只有主人自己能改");
  if (after.push.confirm !== before.push.confirm && !await isOwner(app, by)) throw new HttpError(403, "推送由谁来确认，只有主人自己能改");
  if (!after.report.chatId && SWITCHES.some(k => k !== "nudge" && after.push[k].on && !before.push[k].on)) throw new HttpError(400, "先选好推送到哪个群");
  if (patch.tiers) await requireFlows(app, spaceId, after.tiers!);
  if (patch.tierList && !tierListsFor(spaceId).some(([key]) => key === patch.tierList)) throw new HttpError(400, `这个空间没有级别清单 ${patch.tierList}`);
  const keys = (["columns", "people", "report", "join", "tiers", "tierList", "roles", "autoFlow", "pmo", "standards", "push"] as const).filter(k => !sameJson(before[k], after[k]));
  if (!keys.length) return before;
  await updateSpace(app, spaceId, { settings: { ...(await getSpace(app, spaceId)).settings, tracking: after } });
  await noteSwitches(app, spaceId, before.push, after.push);
  if (keys.includes("pmo")) await lapsePmoDecisions(app, spaceId);
  const only = (t: Tracking) => Object.fromEntries(keys.map(k => [k, t[k] ?? null]));
  await audit(app, by, "tracking.settings", spaceId, { before: only(before), after: only(after) });
  return after;
}
