import { z } from "zod";
import { HttpError, sameJson } from "../../../core/util.ts";
import { type ClassRule, contextClassPorts } from "../../../kernel/modules/context-classes.ts";
import { contextDeclaration } from "../../../kernel/modules/context-registry.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { KIND_GROUPS } from "../../sources/catalog/placement.ts";
import { SOURCE_KINDS } from "../../sources/store.ts";
import { openKinds, searchKinds } from "../rows/kinds.ts";
import { kindNumbers, only, rerankTop, routeName, share } from "./patch.ts";
import { type KindPlan, type PlanPatch, type Route, ROUTES } from "./plan.ts";

/** 一处改动怎么写、怎么并进原来那份、怎么说给人听。工具、网页和提议用同一套。 */

const kindChange = only({
  weight: kindNumbers.weight.nullable().optional().describe("算几份，很灵敏：1 照常，1.1 靠前几名，1.2 靠前十来名，1.5 以上基本整类在最前；0.9 靠后几名，0.5 基本整类在最后；0 不查"),
  max: kindNumbers.max.nullable().optional().describe("一次最多几条"),
  days: kindNumbers.days.nullable().optional().describe("只要最近多少天的，更早的不出现"),
  halfLife: kindNumbers.halfLife.nullable().optional().describe("旧的往后排：份量有一半看新旧，每过这么多天这一半减半，再旧也还剩一半"),
});
const kindsSaid = () => `哪一类内容怎么查，键是种类：${kindNames()}。大类和小类都写时听小类的。值是 false 不查，true 重新查，null 去掉这一层说过的，或者写 {weight, max, days, halfLife}`;
const ROUTES_SAID = `几种找法各算几份，键是：${Object.entries(ROUTES).map(([name, label]) => `${name} ${label}`).join("、")}。值是份数，false 不用这一种，null 去掉这一层说过的`;
export const planChange = z.strictObject({
  kinds: z.record(z.string().min(1).max(40), z.union([z.boolean(), kindChange]).nullable()).optional()
    // 有哪些种类由各模块登记，也会被关掉，所以读到这句话时才列。
    .meta({ get description() { return kindsSaid(); } }),
  routes: z.partialRecord(routeName, z.union([z.boolean(), share]).nullable()).optional().describe(ROUTES_SAID),
  rerank: z.union([z.literal(false), rerankTop]).nullable().optional().describe("重排读前几条，false 不重排，null 去掉这一层说过的"),
  here: share.nullable().optional().describe("发起搜索的那个空间自己的内容乘几，1 是不特别照顾，null 去掉这一层说过的"),
});
export type PlanChange = z.infer<typeof planChange>;

/** `in`：它直接属于哪几类，没单独写的跟着它们。口径是工作文件，工作文件是材料；案例在工作文件里有，在知识页里也有；人物在知识页里有，画像里也有。 */
export type PlanKindName = { name: string; label: string; in: string[]; usual?: KindPlan };
const holder = (parent: string, { kind, uriPrefix }: ClassRule) => parent !== "sources" ? parent : kind ?? (uriPrefix?.startsWith("work/") ? "work" : parent);
/** 说得上名字的种类，只属于一类的跟在那一类后面。关着的不列。 */
export function planKinds(): PlanKindName[] {
  const materials: ReadonlySet<string> = new Set(SOURCE_KINDS);
  const out = new Map<string, PlanKindName>([["sources", { name: "sources", label: "材料", in: [] }]]);
  // 画像没有自己的 context 种类，点名和设置都用 people，它自己的名字不列。
  const open = searchKinds().filter(d => openKinds(d.kind).length), inner = open.filter(d => d.names && !contextDeclaration(d.kind));
  for (const d of open) if (!out.has(d.kind) && !inner.includes(d)) out.set(d.kind, { name: d.kind, label: d.label, in: [], ...(d.usual ? { usual: d.usual } : {}) });
  for (const kind of SOURCE_KINDS) out.set(kind, { name: kind, label: KIND_GROUPS[kind], in: ["sources"] });
  for (const { kind, parent, rules } of contextClassPorts()) {
    // 正好是整整一种材料的（chats 就是 chat），用材料的叫法。
    const whole = parent === "sources" && rules.length === 1 && Object.keys(rules[0]).length === 1 ? rules[0].kind : undefined;
    if (whole && !contextActive(kind)) out.delete(whole);
    // 和一种材料重名的点不到：工作近况那一页也叫 work。
    if (whole || materials.has(kind) || !contextActive(kind) || !out.has(parent)) continue;
    const at: PlanKindName = out.get(kind) ?? { name: kind, label: contextDeclaration(kind)?.declaration.label ?? kind, in: [] };
    at.in = [...new Set([...at.in, ...rules.map(r => holder(parent, r))])];
    out.set(kind, at);
  }
  for (const d of inner) for (const name of d.names!.slice(1)) {
    const at = out.get(name);
    if (at) at.in.push(d.kind);
    else out.set(name, { name, label: contextDeclaration(name)?.declaration.label ?? name, in: [] });
  }
  const all = [...out.values()], under = (name: string): PlanKindName[] => all.filter(k => k.in.length === 1 && k.in[0] === name).flatMap(k => [k, ...under(k.name)]);
  return all.filter(k => k.in.length !== 1).flatMap(k => [k, ...under(k.name)]);
}
/** 每一类的名字和叫法，属于哪一类的写在那一类的括号里。 */
export function kindNames(kinds = planKinds(), within?: string): string {
  return kinds.filter(k => within === undefined ? k.in.length !== 1 : k.in.length === 1 && k.in[0] === within).map(k => {
    const inside = kindNames(kinds, k.name);
    return `${k.name} ${k.label}${inside && `（其中 ${inside}）`}`;
  }).join("、");
}

const settled = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as { [K in keyof T]?: NonNullable<T[K]> };
const some = <T extends object>(o: T) => (Object.keys(o).length ? o : undefined);

/** 改动并进同一层原来那份：没提到的照旧，null 的去掉。 */
export function applyChange(old: PlanPatch, change: PlanChange): PlanPatch {
  const kinds: Record<string, KindPlan | false> = { ...old.kinds };
  for (const [name, said] of Object.entries(change.kinds ?? {})) {
    if (said === null) delete kinds[name];
    else if (said === false) kinds[name] = false;
    else {
      // 上一层或大类说了不查的，写明份数才算重新查。
      const next = settled({ ...(said === true && { weight: 1 }), ...(kinds[name] || {}), ...(said !== true && said) }) as KindPlan;
      if (next.weight === 0) kinds[name] = false;
      else if (Object.keys(next).length) kinds[name] = next;
      else delete kinds[name];
    }
  }
  return settled({
    routes: some(settled({ ...old.routes, ...change.routes })),
    kinds: some(kinds),
    rerank: change.rerank === undefined ? old.rerank : change.rerank,
    here: change.here === undefined ? old.here : change.here,
  }) as PlanPatch;
}

/** 有不认得的种类就不收，说清能写哪些。`kept`：原来就写着的照收，它那一类可能刚关掉。 */
export function checkKinds(names: readonly string[], kept: PlanPatch["kinds"] = {}) {
  const known = planKinds(), strange = names.filter(name => !known.some(k => k.name === name) && kept[name] === undefined);
  if (strange.length) throw new HttpError(400, `没有「${strange.join("」「")}」这一类，可以写的有：${kindNames(known)}`);
}
/** 并好的一份，名字都认得、和原来不一样才收。 */
export function changed(old: PlanPatch, change: PlanChange): PlanPatch {
  checkKinds(Object.keys(change.kinds ?? {}), old.kinds);
  const next = applyChange(old, change);
  if (sameJson(next, applyChange(old, {}))) throw new HttpError(400, "这样改和现在一样");
  return next;
}

const kindText = (k: KindPlan | false) => k === false ? "不查" : [
  k.weight !== undefined && (k.weight === 1 ? "照常算" : `算 ${k.weight} 份`),
  k.max !== undefined && `最多 ${k.max} 条`,
  k.days !== undefined && `只要最近 ${k.days} 天的`,
  k.halfLife !== undefined && `旧的往后排（${k.halfLife} 天）`,
].filter(Boolean).join("，") || "照常查";
const routeText = (w: number | boolean) => w === true ? "照默认算" : w ? `算 ${w} 份` : "不用";

const HERE = "发起搜索的空间自己的内容";
export type PlanLine = { key: string; label: string; text: string };
/** 一份里写了的各处，一处一行。 */
export function planLines(patch: PlanPatch): PlanLine[] {
  const labels = new Map(planKinds().map(k => [k.name, k.label]));
  return [
    ...Object.entries(patch.kinds ?? {}).map(([name, k]) => ({ key: `kinds.${name}`, label: labels.get(name) ?? name, text: kindText(k) })),
    ...(Object.entries(patch.routes ?? {}) as [Route, number | boolean][]).map(([name, w]) => ({ key: `routes.${name}`, label: `找法：${ROUTES[name] ?? name}`, text: routeText(w) })),
    ...(patch.rerank === undefined ? [] : [{ key: "rerank", label: "重排", text: patch.rerank === false ? "不重排" : `读前 ${patch.rerank} 条` }]),
    ...(patch.here === undefined ? [] : [{ key: "here", label: HERE, text: `乘 ${patch.here}` }]),
  ];
}

/** 两版之间哪几处不一样。null 是那一版没写，跟上一层或默认。 */
export function planDiff(before: PlanPatch, after: PlanPatch) {
  const was = new Map(planLines(before).map(l => [l.key, l])), is = new Map(planLines(after).map(l => [l.key, l]));
  return [...new Set([...was.keys(), ...is.keys()])].flatMap(key => {
    const a = was.get(key), b = is.get(key);
    return a?.text === b?.text ? [] : [{ key, label: (b ?? a)!.label, before: a?.text ?? null, after: b?.text ?? null }];
  });
}

const UNSET: Record<keyof typeof kindNumbers, string> = { weight: "份数不再单独说", max: "不限几条", days: "不限几天", halfLife: "不按新旧往后排" };
/** 只说这次要改的，不带这一层原来写了什么：看不到原来那份的人也能看。 */
export function changeLines(change: PlanChange): PlanLine[] {
  const labels = new Map(planKinds().map(k => [k.name, k.label])), said = new Map(planLines(applyChange({}, change)).map(l => [l.key, l]));
  const dropped = (key: string, label: string): PlanLine => ({ key, label, text: "这一层不再单独说" });
  return [
    ...Object.entries(change.kinds ?? {}).map(([name, k]) => {
      const key = `kinds.${name}`, line = said.get(key), label = labels.get(name) ?? name;
      if (!k || k === true) return line ?? dropped(key, label);
      const gone = Object.entries(k).flatMap(([field, v]) => v === null ? [UNSET[field as keyof typeof UNSET]] : []);
      return { key, label, text: [...(line ? [line.text] : []), ...gone].join("，") };
    }),
    ...(Object.keys(change.routes ?? {}) as Route[]).map(name => said.get(`routes.${name}`) ?? dropped(`routes.${name}`, `找法：${ROUTES[name]}`)),
    ...(change.rerank === undefined ? [] : [said.get("rerank") ?? dropped("rerank", "重排")]),
    ...(change.here === undefined ? [] : [said.get("here") ?? dropped("here", HERE)]),
  ];
}

/**
 * 有哪些按设好的没查，一句话，没有就是空的。不说的话，没查会被当成没有。`asked`：这次只问这几类，只说它们里面的，
 * 和它们没单独写、照着大类来的。
 */
export function planGaps({ kinds = {} }: PlanPatch, asked?: readonly string[]): string {
  const known = new Map(planKinds().map(k => [k.name, k])), up = (name: string) => known.get(name)?.in ?? [];
  const within = (name: string, top: string): boolean => name === top || up(name).some(p => within(p, top));
  const set = (name: string): KindPlan => { const k = kinds[name]; return k === false ? { weight: 0 } : k ?? {}; };
  const follows = (name: string, field: "weight" | "days"): string[] => set(name)[field] === undefined ? up(name).flatMap(p => follows(p, field)) : [name];
  const on = (name: string) => { const by = follows(name, "weight"); return !by.length || by.some(n => set(n).weight); };
  const about = (field: "weight" | "days") => Object.keys(kinds).filter(name => known.has(name) && set(name)[field] !== undefined
    && (!asked || asked.some(a => within(name, a) || follows(a, field).includes(name))));
  const label = (name: string) => known.get(name)!.label;
  const off = about("weight").filter(name => !set(name).weight).map(name => {
    const still = Object.keys(kinds).filter(k => k !== name && known.has(k) && within(k, name) && set(k).weight);
    return `${label(name)}${still.length ? `（${still.map(label).join("、")}除外）` : ""}`;
  });
  const old = about("days").filter(on).map(name => `${label(name)}只查了最近 ${set(name).days} 天的`);
  return off.length || old.length ? `按设好的检索方式，${[...(off.length ? [`没查${off.join("、")}`] : []), ...old].join("，")}` : "";
}
