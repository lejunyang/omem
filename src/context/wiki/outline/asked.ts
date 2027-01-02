/** 别处指到的一栏（docs/v2/context/wiki-outline.md“在这一栏里查”）：检索工具传的，群、规则和流程里设的，和合检索方式时要的。 */
import type { App } from "../../../core/app.ts";
import { findSpace } from "../../../core/spaces.ts";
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

const OFF = "Wiki 栏目未启用";
const missing = (spaceId: string, asked: string, sections: readonly Section[]) => new HttpError(404, !sections.length ? `空间 ${spaceId} 还没有栏目`
  : `空间 ${spaceId} 没有栏目「${asked}」，有 ${sections.slice(0, 20).map(s => s.name).join("、")}${sections.length > 20 ? " 等，用 list_wiki_sections 查全部" : ""}`);

/**
 * 群、规则和流程里指定的一栏，`ref` 是存下来的写法“空间/栏目 id”。栏目名和目录也认，只写栏目就是 `home` 里的。
 * 没有的、这个人看不到的都不收。
 */
export async function pickedSection(app: App, userId: string, asked: string, home?: string): Promise<{ ref: string; name: string }> {
  if (!moduleEnabled("wiki")) throw new HttpError(400, OFF);
  const cut = asked.indexOf("/"), spaceId = cut > 0 ? asked.slice(0, cut).trim() : home, name = cut > 0 ? asked.slice(cut + 1) : asked;
  if (!spaceId) throw new HttpError(400, "还要写是哪个空间的栏目，写成“空间 id/栏目名”");
  if (!await findSpace(app, spaceId) || !await can(app, userId, "wiki.view", spaceId)) throw new HttpError(404, `没有空间 ${spaceId}，或者看不到它的 Wiki`);
  const sections = listSections(app, spaceId), found = sectionNamed(sections, name);
  if (!found) throw missing(spaceId, name, sections);
  return { ref: `${spaceId}/${found.id}`, name: found.name };
}

/** 工具里点名的一栏。找不到就说有哪些，不让人以为是没有结果。 */
export async function askedSection(ctx: ToolContext, requested: string | undefined, asked: string): Promise<Section> {
  if (!moduleEnabled("wiki")) throw new HttpError(400, OFF);
  const id = await space(ctx, requested);
  for (const reader of readersFor(ctx)) if (!await can(ctx.app, reader, "wiki.view", id)) throw new HttpError(403, `本次任务不能看空间 ${id} 的 Wiki`);
  const sections = listSections(ctx.app, id), found = sectionNamed(sections, asked);
  if (!found) throw missing(id, asked, sections);
  return found;
}
