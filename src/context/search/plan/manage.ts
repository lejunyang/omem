import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { findSpace } from "../../../core/spaces.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { type LayerBy, layerHistory, type LayerKind, revertLayer, writeLayer } from "../../../kernel/asks/plans/versions.ts";
import { can, isOwner } from "../../../kernel/identity/permissions.ts";
import { changed, planChange, type PlanChange, planDiff } from "./change.ts";
import { GLOBAL, type PlanLayer, type PlanPlace, PLAN_TASK, placeOf, storedPlans } from "./layers.ts";
import type { PlanPatch } from "./plan.ts";

/** 谁能看、谁能定一份检索方式，怎么存、怎么退。对助手说、在网页里改、采纳别人的提议都走这里。 */

const KEPT: LayerKind = { audit: "search-plan" };
const spaceId = z.string().trim().min(1).max(200);
export const planTarget = z.strictObject({ space: spaceId.optional() });
export const planEdit = planChange.extend(planTarget.shape);
export const planSave = planEdit.extend({ reason: z.string().trim().max(500).optional() });

/** `spaces`：这次最多够得着哪些空间，null 是不另外限制。 */
export type PlanCaller = { app: App; userId: string; spaces: string[] | null };

/** 访客和只看的人不算。 */
export async function planEditor(app: App, userId: string) {
  const user = await findUser(app, userId);
  return activeUser(user) && user.kind === "person" && user.role !== "viewer" && user.role !== "observer";
}

/** 全局归主人定，空间归能管这个空间的人定。 */
export const decidesPlan = ({ app, userId }: Pick<PlanCaller, "app" | "userId">, place: PlanPlace) =>
  place.scope === "global" ? isOwner(app, userId) : can(app, userId, "space.manage", place.scope_id);

/** 说的是哪一层。空间要读得到，读不到的和没有这个空间一样说。 */
export async function planPlace({ app, userId, spaces }: PlanCaller, space?: string): Promise<PlanPlace> {
  if (!await planEditor(app, userId)) throw new HttpError(403, "访客和只看的人不能用检索方式");
  if (!space) return GLOBAL;
  const found = await findSpace(app, space);
  if (!found || found.kind === "worktree" || spaces && !spaces.includes(space) || !await can(app, userId, "space.read", space))
    throw new HttpError(404, `没有空间 ${space}，或者你看不到它`);
  return placeOf(space);
}

/** 要自己有权定才往下走的：看这一层写了什么，存，退回。 */
export async function ownPlace(caller: PlanCaller, space?: string): Promise<PlanPlace> {
  const place = await planPlace(caller, space);
  if (!await decidesPlan(caller, place)) throw new HttpError(403, place.scope === "global" ? "全局的检索方式只有主人能看和改" : "只有空间的管理者能看和改这个空间的检索方式");
  return place;
}

/** 这一处改完以后是哪一份，还没存。 */
export async function planned(app: App, place: PlanPlace, change: PlanChange): Promise<{ patch: PlanPatch; old?: PlanLayer }> {
  const old = (await storedPlans(app, place.scope_id))[place.scope];
  return { patch: changed(old?.patch ?? {}, change), old };
}

export async function writeSearchPlan(app: App, place: PlanPlace, change: PlanChange, reason: string, by: LayerBy, userId: string): Promise<string> {
  const { patch, old } = await planned(app, place, change);
  return writeLayer(app, { task: PLAN_TASK, ...place, patch, reason, replaces: old?.id ?? null }, by, userId, KEPT);
}

/** `only`：只退这一版，已经又改过就不退。 */
export const revertSearchPlan = (app: App, place: PlanPlace, reason: string, userId: string, only?: string) =>
  revertLayer(app, { task: PLAN_TASK, ...place }, userId, reason, KEPT, { only });

const VERSIONS = 20;
/** 一层现在写了什么、上一层说了什么、最近改过的各版（`changes`：比它换掉的那版改了哪几处）。 */
export async function readSearchPlan(app: App, place: PlanPlace) {
  const stored = await storedPlans(app, place.scope_id), layer = stored[place.scope];
  const versions = await layerHistory<PlanPatch>(app, PLAN_TASK, [place], KEPT.audit, VERSIONS + 1);
  return {
    patch: layer?.patch ?? {}, above: place.scope === "space" ? stored.global?.patch ?? {} : {},
    layer: layer ? { id: layer.id, by: layer.by, by_user: layer.by_user, reason: layer.reason, created_at: layer.created_at } : null,
    history: versions.slice(0, VERSIONS).map((v, i) => ({ ...v, changes: planDiff(versions.slice(i + 1).find(o => o.state !== "reverted")?.patch ?? {}, v.patch) })),
  };
}
