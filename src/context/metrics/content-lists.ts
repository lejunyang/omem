/** 栏目里现查的口径（kernel/modules/content-lists.ts）。 */
import { seqMap } from "../../core/seq.ts";
import { spacesWithCapabilityFor } from "../../kernel/identity/visibility/readers.ts";
import { changedSince, registerContentList, titleMatcher } from "../../kernel/modules/content-lists.ts";
import { hrefFor } from "../shared/addresses/address.ts";
import { sourceAddress } from "../shared/addresses/source.ts";
import { readableDefinitions } from "./definitions.ts";

export function registerDefinitionContents() {
  registerContentList("definitions", {
    label: "口径", tools: ["read_source"], tree: { folder: "~definitions" },
    hint: "只要有一个栏目列了口径，助手就能在这个空间写入新的口径。全部去掉以后，已有的口径仍保留。",
    says: "收录数据口径", planning: "分析页引用对应条目",
    async list({ app, readers, space, where, limit }) {
      for (const cap of ["sources.view", "metrics.view"] as const) {
        const allowed = await spacesWithCapabilityFor(app, readers, cap);
        if (allowed && !allowed.includes(space)) return null;
      }
      const matches = titleMatcher(where), since = changedSince(where);
      const rows = (await readableDefinitions(app, [space], readers))
        .filter(d => !d.restricted && d.updatedAt >= since && [d.object, d.table?.name ?? "", ...d.aliases].some(matches)).slice(0, limit);
      return { rows: await seqMap(rows, async d => {
        const address = await sourceAddress(app, d.id);
        return { ref: "src:" + d.id, title: d.object, note: [d.table?.name !== d.object && d.table?.name, d.unsettled.length && `${d.unsettled.length} 处待确认`].filter(Boolean).join("，"),
          updatedAt: d.updatedAt, ...(address && { href: hrefFor(address) }) };
      }) };
    },
  });
}
