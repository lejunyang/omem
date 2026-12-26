import { classify } from "../../../kernel/modules/context-classes.ts";
import type { App } from "../../../core/app.ts";
import { getRun, isAnswer } from "../../../kernel/agent/run/runs.ts";
import { pageKind } from "../../../kernel/modules/plugins/catalog/formats.ts";

export const isIndex = (slug: string, kind?: string) => slug === "index" || slug.endsWith("/index") || kind === "index";

/** Wiki 的知识页。目录、其他种类的页面和插件页面各按原有规则写入。 */
export function isWikiKnowledgePage(spaceId: string, slug: string, kind?: string) {
  return !isIndex(slug, kind) && !classify("pages", { slug, kind }).length && !pageKind(spaceId, kind);
}

/** 能不能收起：知识页、案例和人物卡可以；目录页、工作近况和插件自己的页面不行，它们有各自的维护流程。 */
export const canShelve = (spaceId: string, slug: string, kind?: string) =>
  !isIndex(slug, kind) && !pageKind(spaceId, kind) && !classify("pages", { slug, kind }).includes("work");

/** 对话里要写的页，也包括回答者转交给另一个 Agent 的写作。 */
export async function requestedPage(app: App, runId: string | null | undefined) {
  for (let at = runId, hops = 0; at && hops < 6; hops++) {
    const r = await getRun(app, at);
    if (isAnswer(r)) return true;
    at = r.parentId;
  }
  return false;
}
