import { seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { findSpace, listSpaces } from "../../../core/spaces.ts";
import { rolesOf } from "../../../context/items/tracking/roles.ts";
import { tiersOf } from "../../../context/items/tracking/tiers.ts";
import type { FlowDefinition, FlowStage } from "../definitions.ts";
import { byPerson, gatePerson, roleRefOf } from "../people.ts";

const roles = (s: FlowStage) => [byPerson(s), gatePerson(s)].flatMap((ref) => roleRefOf(ref ?? "") ?? []);

/** 这份流程会用到的团队：归空间的看那个空间，通用的看它写的适用空间，没写就看所有团队空间。 */
async function teams(app: App, f: FlowDefinition) {
  if (f.space) return [f.space];
  return f.for?.spaces?.length ? f.for.spaces : (await listSpaces(app)).filter((s) => s.kind !== "personal").map((s) => s.id);
}

/** 这些团队的级别：编号到名字。 */
export const teamTiers = async (app: App, f: FlowDefinition) => new Map(await seqFlatMap(await teams(app, f), async (id) => (await tiersOf(app, id)).tiers.map((t) => [t.id, t.label] as const)));
/** 同上，没写级别的流程不用去查。 */
export const tierNames = async (app: App, f: FlowDefinition) => f.stages.some((s) => s.tiers) ? await teamTiers(app, f) : new Map<string, string>();

/** 级别编号清单里已经没有的、角色还没设人的：页面和校验给提示，照样能存能走。 */
export async function teamHints(app: App, f: FlowDefinition): Promise<string[]> {
  const tiers = await tierNames(app, f), whose = f.space ? `「${(await findSpace(app, f.space))?.name ?? f.space}」` : "哪个团队";
  const set = f.stages.some((s) => roles(s).length) ? new Set(await seqFlatMap(await teams(app, f), async (id) => (await rolesOf(app, id)).map((r) => r.id))) : new Set<string>();
  const none = f.space ? "没有" : "都没有";
  return f.stages.flatMap((s) => [
    ...(s.tiers ?? []).filter((t) => !tiers.has(t)).map((t) => `「${s.name}」写的级别 ${t}，${whose}的级别清单里${none}：没有事项会按它走这一段`),
    ...roles(s).filter((r) => !set.has(r)).map((r) => `「${s.name}」写的角色 ${r}，${whose}的团队跟踪设置里${none}设人：轮到时算事项主人的`),
  ]);
}
