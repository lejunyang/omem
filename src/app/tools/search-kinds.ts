import { all } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import type { SearchOptions } from "../../context/search/search.ts";
import { recordGuest } from "../../context/shared/addresses/records.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";

/** `search` 能点名的种类，叫法和 context/search/plan/scope.ts 同一套。 */
export const KINDS = ["sources", "doc", "code", "chat", "note", "web", "meeting", "work", "definitions", "pages", "cases", "memory", "requirements", "items", "lines", "profiles"] as const;
type Kind = (typeof KINDS)[number];

/**
 * 事项、工作线和画像这次能不能查、在哪些空间里查。和读它们的工具（read_item、read_profile）一个口径，读得开才给。
 * 回放时分不出它们当时是什么样，插件限定了材料空间时它们也不在内。访客只看共享空间里的工作线和画像。
 */
export async function recordScope(ctx: ToolContext, kinds?: readonly Kind[]): Promise<Pick<SearchOptions, "kinds" | "reach">> {
  const guest = recordGuest(ctx), open = !ctx.view && !ctx.sourceSpaces && (!guest || !!ctx.tools && !!ctx.spaces);
  const items = open && (!ctx.tools || ctx.tools.has("read_item")), profiles = open && (!ctx.tools || ctx.tools.has("read_profile"));
  const refused = [...!items && kinds?.some(k => k === "items" || k === "lines") ? ["事项和工作线"] : [], ...!profiles && kinds?.includes("profiles") ? ["画像"] : []];
  if (refused.length) throw new HttpError(403, `这一次不能查${refused.join("、")}`);
  const shared = guest && (items || profiles)
    ? (await all<{ id: string }>(ctx.app.db, "select id from spaces where kind <> 'personal' and id in (select value from json_each(?))", JSON.stringify(ctx.spaces))).map(s => s.id) : undefined;
  const discovery = ctx.itemDiscoverySpaces ?? undefined, lines = shared && discovery ? shared.filter(id => discovery.includes(id)) : shared ?? discovery;
  return {
    kinds: { ...(items && !guest ? {} : { items: false }), ...(items && guest ? { lines: { weight: 1 } } : {}), ...(profiles ? {} : { profiles: false }) },
    reach: { ...(lines ? { items: lines } : {}), ...(shared ? { profiles: shared } : {}) },
  };
}
