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
import { MAX_SECTIONS, type Section } from "./schema.ts";
import { listSections, readSectionDir, readSectionFiles, serializeSection, writeSections } from "./sections.ts";

const TEMPLATES = fileURLToPath(new URL("./templates/", import.meta.url));

export type OutlineSet = { name: string; sections: Section[] };

/** 场景包里的一套：写坏的栏目不算；栏目超过上限时整套不能用。 */
function readPackSet({ name, files }: PackOutlineSet) {
  const { sections, problems } = readSectionFiles(files);
  const errors = problems.map(p => `outlines/${name}/${p.id}.md：${p.message}`);
  if (sections.length <= MAX_SECTIONS) return { sections, errors };
  return { sections: [], errors: [...errors, `outlines/${name}：一份提纲最多 ${MAX_SECTIONS} 个栏目，这一套有 ${sections.length} 个`] };
}

export function outlineSets(): OutlineSet[] {
  const sets = readdirSync(TEMPLATES).map(name => ({ name, sections: readSectionDir(join(TEMPLATES, name)).sections }));
  for (const p of listPlugins().filter(p => p.enabled)) for (const pack of packOutlineSets(p.dir)) {
    const { sections } = readPackSet(pack);
    // 已经有同名的一套时两套都留着，后来的带上场景包的 id。
    const name = sets.some(s => s.name === pack.name) ? `${pack.name}（${p.manifest.id}）` : pack.name;
    if (sections.length) sets.push({ name, sections });
  }
  return sets;
}

// 场景包的预览和导出（内核经扩展点调用）。样张是本空间的页面，不带走。
extend("wiki", "packOutlines", {
  check: set => readPackSet(set).errors,
  export: (app, spaceId) => listSections(app, spaceId).map(s => ({ id: s.id, raw: serializeSection({ ...s, sample: undefined }) })),
});

/** 从一套模板开始：只给还没有提纲的空间。 */
export async function applyOutlineSet(app: App, spaceId: string, name: string, userId: string) {
  const set = outlineSets().find(s => s.name === name);
  if (!set) throw new HttpError(404, `没有这套模板：${name}`);
  if (listSections(app, spaceId).length) throw new HttpError(409, "这个空间已经有收录提纲了，直接改栏目");
  await writeSections(app, spaceId, set.sections, userId, `套用「${name}」模板`);
  return listSections(app, spaceId);
}
