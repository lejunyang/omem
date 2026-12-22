/** 内置的提纲模板：templates/<套>/<栏目>.md，和空间里的栏目文件同一种写法。套用是复制一份进空间，之后各改各的。 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import type { Section } from "./schema.ts";
import { listSections, readSectionDir, writeSections } from "./sections.ts";

const TEMPLATES = fileURLToPath(new URL("./templates/", import.meta.url));

export type OutlineSet = { name: string; sections: Section[] };

export function outlineSets(): OutlineSet[] {
  return readdirSync(TEMPLATES).map(name => ({ name, sections: readSectionDir(join(TEMPLATES, name)).sections }));
}

/** 从一套模板开始：只给还没有提纲的空间。 */
export function applyOutlineSet(app: App, spaceId: string, name: string, userId: string) {
  const set = outlineSets().find(s => s.name === name);
  if (!set) throw new HttpError(404, `没有这套模板：${name}`);
  if (listSections(app, spaceId).length) throw new HttpError(409, "这个空间已经有收录提纲了，直接改栏目");
  writeSections(app, spaceId, set.sections, userId, `套用「${name}」模板`);
  return listSections(app, spaceId);
}
