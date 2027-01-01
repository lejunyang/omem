import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { upkeepRoles } from "../../../kernel/agent/role-catalog.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import type { LayerRow } from "../../../kernel/asks/plans/versions.ts";
import { planKinds } from "./change.ts";
import { mergePlans, type PlanPatch } from "./plan.ts";

/** 存在分层改动那张表里的名字（kernel/asks/plans/versions.ts）。 */
export const PLAN_TASK = "search";
export type PlanPlace = { scope: "global"; scope_id: "" } | { scope: "space"; scope_id: string };
export const GLOBAL: PlanPlace = { scope: "global", scope_id: "" };
export const placeOf = (space?: string | null): PlanPlace => (space ? { scope: "space", scope_id: space } : GLOBAL);

type SectionPlan = (app: App, spaceId: string, section: string) => Promise<PlanPatch | undefined>;
let sectionPlan: SectionPlan | undefined;
/** 栏目那一层写在栏目文件里，由管栏目的模块给。没登记就当没有。 */
export function registerSectionPlan(read: SectionPlan) {
  sectionPlan = read;
}

export type PlanLayer = Omit<LayerRow<PlanPlace["scope"]>, "patch"> & { patch: PlanPatch };
/** 全局和这个空间现在生效的各一版。 */
export async function storedPlans(app: App, spaceId?: string | null): Promise<Partial<Record<PlanPlace["scope"], PlanLayer>>> {
  const rows = await all<LayerRow<PlanPlace["scope"]>>(app.db, `select * from decision_plan_layers where task=? and status='active'
    and (scope='global' or (scope='space' and scope_id=?))`, PLAN_TASK, spaceId ?? "");
  return Object.fromEntries(rows.map(r => [r.scope, { ...r, patch: JSON.parse(r.patch) as PlanPatch }]));
}

export type PlanAsk = {
  /** 从哪个空间发起的。一次查几个空间也只按它的。 */
  spaceId?: string | null;
  section?: string | null;
  /** 这一次另外说的。 */
  call?: PlanPatch;
  /** 这一次点名要查的种类：存着的说不查，也照样查。 */
  asked?: readonly string[];
  /** 这一次给了从什么时候起：存着的“只要最近几天”不算。 */
  since?: string;
  /** 试算时换上还没存的那一层。 */
  trying?: PlanPlace & { patch: PlanPatch };
};

/** 这一次按哪份检索方式查：全局、空间、栏目、这一次，后面的盖前面的，只盖写了的那几项。 */
export async function planFor(app: App, { spaceId, section, call, asked, since, trying }: PlanAsk): Promise<PlanPatch & { home?: string }> {
  const stored = await storedPlans(app, spaceId);
  const layer = (place: PlanPlace) => trying?.scope === place.scope && trying.scope_id === place.scope_id ? trying.patch : stored[place.scope]?.patch;
  const kept = mergePlans(layer(GLOBAL), spaceId ? layer(placeOf(spaceId)) : undefined, spaceId && section ? await sectionPlan?.(app, spaceId, section) : undefined);
  return { ...mergePlans(kept.kinds && (asked || since) ? { ...kept, kinds: thisTime(kept.kinds, asked, since) } : kept, call), ...(spaceId ? { home: spaceId } : {}) };
}

type Kinds = NonNullable<PlanPatch["kinds"]>;
function thisTime(kinds: Kinds, asked: readonly string[] = [], since?: string): Kinds {
  const out = Object.fromEntries(Object.entries(kinds).map(([name, k]) => {
    if (!k || !since) return [name, k];
    const { days: _, ...rest } = k;
    return [name, rest];
  }));
  const within = new Map(planKinds().map(k => [k.name, k.in]));
  const off = (name: string) => { const k = kinds[name]; return k === false ? true : k?.weight === undefined ? undefined : k.weight === 0; };
  for (const name of asked) if (off(name) ?? within.get(name)?.some(off)) out[name] = { ...(out[name] || {}), weight: 1 };
  return out;
}

/**
 * 工具里的一次检索按哪份。点名查一个空间就按那个空间的，别的都按这次运行所在的空间。回放要和当时一样，
 * 写页面、核对、精读这些整理知识的角色要查全，都不看这些设置。
 */
export async function planForTool(ctx: ToolContext, { space, ...ask }: Omit<PlanAsk, "spaceId" | "trying"> & { space?: string | null } = {}) {
  if (ctx.view || ctx.role && upkeepRoles.has(ctx.role)) return { ...ask.call };
  return planFor(ctx.app, { ...ask, spaceId: space && space !== "*" ? space : ctx.spaceId });
}
