/**
 * The condition that a memory or a page waits to be written again without what was deleted on purpose
 * (src/context/erasure/rewrite.ts): the usual reviews leave it alone meanwhile. `id`: its id in the query.
 */
export const awaitsRewrite = (kind: "memory" | "page", id: string) =>
  `exists (select 1 from erasure_items er where er.kind = '${kind}' and er.ref = ${id} and er.state in ('rewrite', 'masked'))`;
/** 还多一种：整条藏起来、等着擦掉的。这几种时候谁都搜不到它。 */
export const erasing = (kind: "item" | "profile" | "source", id: string) =>
  `exists (select 1 from erasure_items er where er.kind = '${kind}' and er.ref = ${id} and er.state in ('rewrite', 'masked', 'hidden'))`;
