/**
 * 提纲模板：内置的 templates/<套>/<栏目>.md，和启用着的场景包带来的 outlines/<套>/，和空间里的栏目文件同一种写法。
 * 套用是复制一份进空间，之后各改各的。
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { packOutlineSets, type PackOutlineSet } from "../../../kernel/modules/plugins/catalog/pack-files.ts";
import { listPlugins } from "../../../kernel/modules/plugins/registry.ts";
import type { Section } from "./schema.ts";
import { templateSlots } from "./field-list.ts";
import { requireNoOpenOutline } from "./state.ts";
import { checkedSection, editableOutline, listSections, readSectionDir, readSectionFiles, sectionBase, sectionFileText, writeSections } from "./sections.ts";

const TEMPLATES = fileURLToPath(new URL("./templates/", import.meta.url));

export type OutlineSet = { key: string; name: string; plugin?: string; sections: Section[] };
export type TemplatePick = { key: string; id: string; base: string };

/** 场景包里的一套：写坏的栏目单独提示，其他栏目照常可选。 */
function readPackSet({ name, files }: PackOutlineSet) {
  const { sections, problems } = readSectionFiles(files);
  const errors = problems.map(p => `outlines/${name}/${p.id}.md：${p.message}`);
  return { sections, errors };
}

export function outlineSets(): OutlineSet[] {
  const sets: OutlineSet[] = readdirSync(TEMPLATES).map(name => ({ key: `/${name}`, name, sections: readSectionDir(join(TEMPLATES, name)).sections }));
  for (const p of listPlugins().filter(p => p.enabled)) for (const pack of packOutlineSets(p.dir)) {
    const { sections } = readPackSet(pack);
    // 已经有同名的一套时两套都留着，后来的带上场景包的 id。
    const name = sets.some(s => s.name === pack.name) ? `${pack.name}（${p.manifest.id}）` : pack.name;
    if (sections.length) sets.push({ key: `${p.manifest.id}/${pack.name}`, name, plugin: p.manifest.name, sections });
  }
  return sets;
}

// 场景包的预览和导出（内核经扩展点调用）。样张是本空间的页面，不带走。
extend("wiki", "packOutlines", {
  check: set => readPackSet(set).errors,
  export: (app, spaceId) => listSections(app, spaceId).map(s => ({ id: s.id, raw: sectionFileText({ ...s, sample: undefined }) })),
});

/** 按名称整套使用的旧入口：只给还没有提纲的空间。 */
export async function applyOutlineSet(app: App, spaceId: string, name: string, userId: string) {
  const set = outlineSets().find(s => s.name === name);
  if (!set) throw new HttpError(404, `没有这套模板：${name}`);
  return addTemplateSections(app, spaceId, set.sections.map(s => ({ key: set.key, id: s.id, base: sectionBase(s)! })), userId, true);
}

/** 只接受选过的模板引用。确认时重新从启用的插件取文件，全部通过后才落盘。 */
export async function addTemplateSections(app: App, spaceId: string, picks: TemplatePick[], userId: string, emptyOnly = false) {
  await requireNoOpenOutline(app, spaceId);
  const { sections } = editableOutline(app, spaceId);
  if (emptyOnly && sections.length) throw new HttpError(409, "已经有提纲，请选择要补充的栏目");
  if (!picks.length) throw new HttpError(400, "请先选择栏目");
  const catalog = new Map(outlineSets().map(s => [s.key, s]));
  const slots = templateSlots(sections), added: Section[] = [];
  let order = Math.max(0, ...sections.map(s => s.order ?? 99));
  for (const { key, id, base } of picks) {
    const template = catalog.get(key)?.sections.find(s => s.id === id);
    if (!template || sectionBase(template) !== base) throw new HttpError(409, "模板已经变化或不再可用，请重新选择");
    // 单独挑栏目时不能按同名 id 误连到已有栏目或别的模板套装。只复制当前有效的写法。
    const linked = template.templateFrom && picks.some(p => p.key === key && p.id === template.templateFrom);
    const next = checkedSection(spaceId, { ...template, ...(!linked && template.templateFrom ? { templateFrom: undefined } : {}),
      sample: undefined, order: ++order });
    const problem = slots.conflict(next);
    if (problem) throw new HttpError(409, `「${next.name}」${problem}，请重新选择`);
    slots.add(next);
    added.push(next);
  }
  await writeSections(app, spaceId, added, userId, `从模板添加${added.map(s => `「${s.name}」`).join("、")}`);
  return listSections(app, spaceId);
}
