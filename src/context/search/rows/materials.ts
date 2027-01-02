import type { App } from "../../../core/app.ts";
import { seqEach } from "../../../core/seq.ts";
import { type ClassRule, classify, contextClassPorts } from "../../../kernel/modules/context-classes.ts";
import { searchKinds } from "./kinds.ts";
import { dropItems, indexItems } from "./store.ts";

/** 条目就是材料的那几种：口径、产出的用途。 */
const defs = () => searchKinds().filter(d => d.type === "chunk");

/** 这份材料的片段刚重写过：整份由行来找的，行也跟着重写。在同一个事务里。 */
export const indexSourceRows = (app: App, id: string, source: { kind: string; uri: string }) =>
  seqEach(defs().filter(d => classify("sources", source).some(k => k === d.kind)), d => indexItems(app, d.kind, [id]));
/** 换了空间、换了路径：它自己的行，依据写在它上面的条目，都重新看一遍。 */
export const reindexSourceRows = (app: App, id: string) => seqEach(searchKinds(), async d =>
  indexItems(app, d.kind, d.type === "chunk" ? [id] : await d.restingOn?.(app, id) ?? []));
export const dropSourceRows = (app: App, id: string) => seqEach(defs(), d => dropItems(app, d.kind, [id]));

/** 已经由行来找的材料，取片段时不再收一遍，否则同一条算两份。`searched` 是这次查的行的种类。 */
export const foundByRows = (searched: readonly string[]): ClassRule[] => {
  const own = defs().map(d => d.kind).filter(k => searched.includes(k));
  return contextClassPorts("sources").filter(p => own.includes(p.kind)).flatMap(p => p.rules);
};
