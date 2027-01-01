/** 栏目写的检索方式里，种类的名字对不对。形状由 search/plan/patch.ts 管。 */
import { contextDeclaration } from "../../../kernel/modules/context-registry.ts";
import { planKinds } from "../../search/plan/change.ts";
import type { PlanPatch } from "../../search/plan/plan.ts";
import { searchKinds, writtenKinds } from "../../search/rows/kinds.ts";
import { SOURCE_KINDS } from "../../sources/store.ts";

/** 写错了就说能写哪些，没写错是空的。关着的种类照样可以写，打开以后照它查。 */
export function searchProblem(search?: PlanPatch): string {
  const kinds = planKinds(), names = new Set<string>([...kinds.map(k => k.name), ...SOURCE_KINDS, ...searchKinds().flatMap(writtenKinds)]);
  const strange = Object.keys(search?.kinds ?? {}).filter(name => !names.has(name) && !contextDeclaration(name));
  return strange.length ? `search.kinds 里没有「${strange.join("」「")}」这一类，能写的有 ${kinds.map(k => `${k.name}（${k.label}）`).join("、")}` : "";
}
