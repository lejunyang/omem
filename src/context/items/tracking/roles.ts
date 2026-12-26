import type { App } from "../../../core/app.ts";
import { findSpace } from "../../../core/spaces.ts";
import { zonedParts } from "../../../core/util.ts";
import type { Role } from "./schema.ts";
import { trackingOf } from "./settings.ts";

/** 流程里写的角色现在是谁（docs/v2/loops/team-tracking.md 6.4）：团队设置里填一个人，或按星期轮的一张表。 */

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

/** 仓库空间没设的看它上面的团队空间：归团队的流程在这两处都能用。 */
export async function rolesOf(app: App, spaceId: string): Promise<Role[]> {
  const own = (await trackingOf(app, spaceId)).roles ?? [], parent = (await findSpace(app, spaceId))?.parentId;
  return [...own, ...(parent ? (await trackingOf(app, parent)).roles ?? [] : []).filter(r => !own.some(o => o.id === r.id))];
}

/** `at` 那天这个角色是谁；没有这个角色，或那天没排人，`userId` 是 null。 */
export async function roleHolder(app: App, spaceId: string, id: string, at = new Date()): Promise<{ label: string; userId: string | null }> {
  const role = (await rolesOf(app, spaceId)).find(r => r.id === id);
  if (!role) return { label: id, userId: null };
  const who = typeof role.who === "string" ? role.who : role.who[DAYS[zonedParts(at, app.config.timezone).weekday]];
  return { label: role.label, userId: who ?? null };
}
