/** 别处指到的一栏（docs/v2/context/wiki-outline.md“在这一栏里查”）：检索工具传的，和合检索方式时要的。 */
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { space } from "../../../kernel/tools/scope.ts";
import type { Section } from "./schema.ts";
import { listSections } from "./sections.ts";

const clean = (s: string) => s.normalize("NFKC").trim().replace(/^\/+|\/+$/g, "").toLowerCase();
/** 运行里列的是栏目名和目录，照着写就能找到，给 id 也行。 */
export function sectionNamed(sections: readonly Section[], asked: string) {
  const name = clean(asked);
  return sections.find(s => s.id === name) ?? sections.find(s => clean(s.name) === name) ?? sections.find(s => clean(s.folder) === name);
}

/** 一栏写的检索方式。模块关着、栏目已经删了都当没有。 */
export const sectionPlan = async (app: App, spaceId: string, id: string) =>
  moduleEnabled("wiki") ? listSections(app, spaceId).find(s => s.id === id)?.search : undefined;

/** 工具里点名的一栏。找不到就说有哪些，不让人以为是没有结果。 */
export async function askedSection(ctx: ToolContext, requested: string | undefined, asked: string): Promise<Section> {
  if (!moduleEnabled("wiki")) throw new HttpError(400, "Wiki 栏目未启用，去掉 section 再查");
  const id = await space(ctx, requested);
  for (const reader of readersFor(ctx)) if (!await can(ctx.app, reader, "wiki.view", id)) throw new HttpError(403, `本次任务不能看空间 ${id} 的 Wiki，去掉 section 再查`);
  const sections = listSections(ctx.app, id), found = sectionNamed(sections, asked);
  if (found) return found;
  throw new HttpError(404, !sections.length ? `空间 ${id} 还没有栏目，去掉 section 再查`
    : `空间 ${id} 没有栏目「${asked}」，有 ${sections.slice(0, 20).map(s => s.name).join("、")}${sections.length > 20 ? " 等，用 list_wiki_sections 查全部" : ""}`);
}
