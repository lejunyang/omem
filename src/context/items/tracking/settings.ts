import type { App } from "../../../core/app.ts";
import { findSpace, getSpace, updateSpace } from "../../../core/spaces.ts";
import { findUser } from "../../../core/users.ts";
import { HttpError, sameJson } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { normalizeTracking, type Tracking } from "./schema.ts";
import { requireFlows, tierListsFor } from "./tiers.ts";

/**
 * 团队跟踪设置（docs/v2/loops/team-tracking.md 第 7 节），空间设置的 `tracking` 一块：看板分几列、外部账号是哪位成员、推送到哪个群。
 * 来源订阅带着游标和错误，存在 item_provider_targets。
 */
export function trackingOf(app: App, spaceId: string): Tracking {
  const t = findSpace(app, spaceId)?.settings.tracking as Partial<Tracking> | undefined;
  return { columns: t?.columns ?? [], people: t?.people ?? {}, report: t?.report ?? { chatId: null }, ...(t?.tiers ? { tiers: t.tiers } : {}), ...(t?.tierList ? { tierList: t.tierList } : {}), ...(t?.roles?.length ? { roles: t.roles } : {}), ...(t?.autoFlow ? { autoFlow: true } : {}) };
}

/** 改设置，只动给出的几块；审计里留改动前后的样子。 */
export function saveTracking(app: App, spaceId: string, by: string, patch: Partial<Tracking>) {
  const before = trackingOf(app, spaceId);
  const holders = (patch.roles ?? []).flatMap(r => typeof r.who === "string" ? [r.who] : Object.values(r.who));
  for (const id of new Set([...Object.values(patch.people ?? {}).flatMap(accounts => Object.values(accounts)), ...holders]))
    if (!findUser(app, id)) throw new HttpError(400, `没有这位成员：${id}`);
  const after = normalizeTracking({ ...before, ...patch });
  if (patch.tiers) requireFlows(app, spaceId, after.tiers!);
  if (patch.tierList && !tierListsFor(spaceId).some(([key]) => key === patch.tierList)) throw new HttpError(400, `这个空间没有级别清单 ${patch.tierList}`);
  const keys = (["columns", "people", "report", "tiers", "tierList", "roles", "autoFlow"] as const).filter(k => !sameJson(before[k], after[k]));
  if (!keys.length) return before;
  updateSpace(app, spaceId, { settings: { ...getSpace(app, spaceId).settings, tracking: after } });
  const only = (t: Tracking) => Object.fromEntries(keys.map(k => [k, t[k] ?? null]));
  audit(app, by, "tracking.settings", spaceId, { before: only(before), after: only(after) });
  return after;
}
