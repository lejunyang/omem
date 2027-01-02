import { z } from "zod";
import { all } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { kindNames } from "../../context/search/plan/change.ts";
import { searchKind, writtenKinds } from "../../context/search/rows/kinds.ts";
import type { SearchOptions } from "../../context/search/search.ts";
import { recordGuest } from "../../context/shared/addresses/records.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";

/** `search` 点名的种类。有哪些由各模块登记，也会被关掉，所以读到说明时才列，用到时再核对（plan/change.ts 的 checkKinds）。 */
export const askedKinds = z.array(z.string().min(1).max(40)).min(1).optional().meta({
  get description() {
    return `只查这几类，不给就都查：${kindNames()}。找人、找群问 people，画像和人物页都算，写职责、用途或话题就行。事项、工作线和画像平常每样只出最贴近的一条，点名了才多列`;
  },
});

/**
 * 事项、工作线和画像这次能不能查、在哪些空间里查。和读它们的工具（read_item、read_profile）一个口径，读得开才给。
 * 回放时分不出它们当时是什么样，插件限定了材料空间时它们也不在内。访客只看共享空间里的工作线和画像。
 * 点名 people 而画像打不开时，照样给人物页。
 */
export async function recordScope(ctx: ToolContext, kinds?: readonly string[]): Promise<Pick<SearchOptions, "closed" | "reach">> {
  const guest = recordGuest(ctx), open = !ctx.view && !ctx.sourceSpaces && (!guest || !!ctx.tools && !!ctx.spaces);
  const items = open && (!ctx.tools || ctx.tools.has("read_item")), profiles = open && (!ctx.tools || ctx.tools.has("read_profile"));
  if (!items && kinds?.some(k => k === "items" || k === "lines")) throw new HttpError(403, "这一次不能查事项和工作线");
  const shared = guest && (items || profiles)
    ? (await all<{ id: string }>(ctx.app.db, "select id from spaces where kind <> 'personal' and id in (select value from json_each(?))", JSON.stringify(ctx.spaces))).map(s => s.id) : undefined;
  const discovery = ctx.itemDiscoverySpaces ?? undefined, lines = shared && discovery ? shared.filter(id => discovery.includes(id)) : shared ?? discovery;
  return {
    closed: [...writtenKinds(searchKind("items")).filter(k => !items || guest && k !== "lines"), ...(profiles ? [] : ["profiles"])],
    reach: { ...(lines ? { items: lines } : {}), ...(shared ? { profiles: shared } : {}) },
  };
}
