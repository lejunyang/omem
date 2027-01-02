import { classify, closedClassRules, contextClassPorts } from "../../../kernel/modules/context-classes.ts";
import { SOURCE_KINDS } from "../../sources/store.ts";
import type { SkipRule } from "../context-off.ts";
import { openKinds, type SearchKind, searchKinds, writtenKinds } from "../rows/kinds.ts";
import type { Hit } from "../search.ts";
import type { KindPlan, PlanPatch, Route } from "./plan.ts";

const DAY = 86_400_000;

/** 一条内容叫什么，从小类到大类。材料按它的种类叫（doc、chat、code…），其余按 context 种类叫，`sources` 是全部材料。 */
const materialNames = (kind: string, uri?: string) => [...classify("sources", { kind, uri }), kind, "sources"];
export const rowNames = (kind: string): string[] => {
  const def = searchKinds().find(d => writtenKinds(d).includes(kind));
  return [...def?.names ?? new Set([kind, def?.kind ?? kind])];
};
export const namesOf = (h: Pick<Hit, "type" | "kind" | "sourceKind" | "uri">) =>
  h.type === "symbol" ? materialNames("code", h.uri) : h.type === "chunk" ? materialNames(h.sourceKind!, h.uri) : rowNames(h.kind!);

/** 说的是不是材料里的一种。 */
export const isMaterial = (name: string) => name === "sources" || (SOURCE_KINDS as readonly string[]).includes(name) || contextClassPorts("sources").some(p => p.kind === name);

export type ScopeInput = Pick<PlanPatch, "kinds" | "here"> & {
  /** 只查这几类。 */
  only?: readonly string[];
  /** 只要这之后说的、改过的。 */
  since?: string;
  /** 这一次读不开的，写行里的种类。不写进检索方式，免得哪一层设了什么又把它放开。 */
  closed?: readonly string[];
  /** 发起的空间。 */
  home?: string;
};

/**
 * 检索方式在这一次里落到哪些条件上：哪些种类根本不查，哪些太旧不要（都在取候选时就挡掉，免得占了别的名额），
 * 剩下的各乘几、各留几条。
 */
export function searchScope(o: ScopeInput, at = Date.now()) {
  const only = o.only && new Set(o.only);
  const usual = new Map(searchKinds().flatMap(d => d.usual ? [[d.kind, d.usual] as const] : []));
  const plan = (names: readonly string[]): KindPlan => {
    const out: KindPlan = {};
    for (const name of [...names].reverse()) {
      const set = o.kinds?.[name];
      Object.assign(out, usual.get(name), set === false ? { weight: 0 } : set);
    }
    return out;
  };
  const before = (names: readonly string[]) => {
    const { days } = plan(names), cut = days === undefined ? undefined : new Date(at - days * DAY).toISOString();
    return cut && o.since ? (cut > o.since ? cut : o.since) : cut ?? o.since;
  };
  const aged = (names: readonly string[], rule: SkipRule): SkipRule[] => { const cut = before(names); return cut ? [{ ...rule, before: cut }] : []; };

  /** 一路要查哪些。不说是哪一路时，有一路要查就算。 */
  const cover = (route?: Route) => {
    const wanted = (names: readonly string[]) => {
      if (only && !names.some(n => only.has(n))) return false;
      const { weight, routes } = plan(names);
      return weight !== 0 && (!route || !routes || routes.includes(route));
    };
    const materials = new Set<string>();
    const skip: SkipRule[] = [...closedClassRules("sources")];
    for (const kind of SOURCE_KINDS) {
      const names = [kind, "sources"], all = wanted(names);
      // 小类只在和大类说的不一样时才单独写，免得每次多比一遍。
      const apart = contextClassPorts("sources").flatMap(p => p.rules.filter(r => !r.kind || r.kind === kind).map(rule => ({ rule, names: [p.kind, ...names] })));
      const kept = all ? [] : apart.filter(p => wanted(p.names)).map(p => p.rule);
      if (all || kept.length) materials.add(kind);
      if (!all) skip.push({ kind, ...(kept.length ? { unless: kept } : {}) });
      else {
        skip.push(...aged(names, { kind }));
        for (const p of apart) if (o.kinds?.[p.names[0]] !== undefined) skip.push(...(wanted(p.names) ? aged(p.names, { ...p.rule, kind }) : [{ ...p.rule, kind }]));
      }
    }
    return {
      /** 有没有哪种材料要查。 */
      materials: materials.size > 0,
      code: materials.has("code"),
      /** 材料里不进候选的。 */
      skip,
      rows: (def: SearchKind) => openKinds(def.kind).filter(k => !o.closed?.includes(k) && wanted(rowNames(k))),
    };
  };
  const total = cover(), split = Object.values(o.kinds ?? {}).some(k => k && k.routes), lanes = new Map<Route, typeof total>();
  return {
    ...total,
    /** 其中由这一路找的。 */
    by(route: Route) {
      if (!split) return total;
      if (!lanes.has(route)) lanes.set(route, cover(route));
      return lanes.get(route)!;
    },
    /** 行里太旧不要的；不查的种类由 `rows` 去掉。 */
    rowSkip: searchKinds().flatMap(total.rows).flatMap(kind => { const cut = before(rowNames(kind)); return cut ? [{ kind, before: cut }] : []; }),
    /** 这一条乘几。 */
    lean(h: Hit): number {
      const { weight = 1, halfLife, added } = plan(namesOf(h)), from = (added && h.added) || h.at;
      const age = halfLife && from ? Math.max(0, at - Date.parse(from)) / DAY : 0;
      return weight * (halfLife ? 0.5 + 0.5 * 0.5 ** (age / halfLife) : 1) * (o.home && h.spaceId === o.home ? o.here ?? 1 : 1);
    },
    /** 每类最多几条，问一条算一条。点名要查的不受限。`spread`：先多留几倍，最后再收紧。平常的条数按小类各算各的，另设的按设的那一类算。 */
    room(spread = 1) {
      const left = new Map<string, number>();
      return (h: Hit) => {
        const names = namesOf(h), set = names.flatMap(name => { const { max } = o.kinds?.[name] || {}; return max === undefined || only?.has(name) ? [] : [{ name, max }]; });
        const most = set.length || names.some(name => only?.has(name)) ? undefined : names.map(name => usual.get(name)?.max).find(max => max !== undefined);
        const caps = [...set, ...(most === undefined ? [] : [{ name: names[0], max: most }])].map(c => ({ name: c.name, left: left.get(c.name) ?? c.max * spread }));
        if (caps.some(c => c.left <= 0)) return false;
        for (const c of caps) left.set(c.name, c.left - 1);
        return true;
      };
    },
  };
}
export type Scope = ReturnType<typeof searchScope>;
