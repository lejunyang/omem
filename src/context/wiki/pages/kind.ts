import { classify } from "../../../kernel/modules/context-classes.ts";
import { pageKind } from "../../../kernel/modules/plugins/catalog/formats.ts";

export const isIndex = (slug: string, kind?: string) => slug === "index" || slug.endsWith("/index") || kind === "index";

/** Wiki 的知识页。目录、其他种类的页面和插件页面各按原有规则写入。 */
export function isWikiKnowledgePage(spaceId: string, slug: string, kind?: string) {
  return !isIndex(slug, kind) && !classify("pages", { slug, kind }).length && !pageKind(spaceId, kind);
}
