/**
 * 栏目文件以前的写法改成现在的：`mappings` 只能从九个固定字段里挑，现在叫 `fields`，字段自己起名；
 * `definitions`、`views` 合成 `contents`。服务启动时看一遍，有旧写法才改文件并提交。
 * 旧写法别处都不认，等人去跑命令的那段时间里规定会失效，口径也写不进去。
 */
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import YAML from "yaml";
import type { App } from "../../../core/app.ts";
import { commitLibrary } from "../../../core/git.ts";
import { installPage, snapshot } from "../pages/revision.ts";

const FIELDS: Record<string, string> = {
  usage: "适用场景", scope: "适用范围", warning: "易混条件", meaning: "含义",
  grain: "统计粒度", timezone: "业务时区", filter: "筛选和去重", join: "关联规则", verification: "核对方法",
};
const VIEWS: Record<string, string> = { profiles: "people" };
type Old = { mappings?: { field: string; heading: string; mode?: string }[] | null; definitions?: boolean | null; views?: string[] | null };

/** 改好的文件；没有旧写法，或者头部本来就读不出来的，是 null。注释和其余的项原样留着。 */
export function currentSection(raw: string): string | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!front) return null;
  const doc = YAML.parseDocument(front[1]);
  if (doc.errors.length || !YAML.isMap(doc.contents)) return null;
  if (!["mappings", "definitions", "views"].some(k => doc.has(k))) return null;
  const { mappings, definitions, views } = doc.toJS() as Old;
  if (mappings?.length) doc.set("fields", doc.createNode(mappings.map(({ field, heading, mode }) => {
    const name = FIELDS[field] ?? field;
    return { name, ...(mode && mode !== "hint" && { check: mode }), ...(heading !== name && { heading }) };
  })));
  const contents = [...(definitions ? ["definitions"] : []), ...(views ?? []).map(v => VIEWS[v] ?? v)];
  if (contents.length) doc.set("contents", doc.createNode(contents.map(kind => ({ kind }))));
  for (const k of ["mappings", "definitions", "views"]) doc.delete(k);
  return `---\n${doc.toString({ lineWidth: 0 })}---${raw.slice(front[0].length)}`;
}

export function convertSections(app: App): number {
  const changed: string[] = [];
  for (const space of readdirSync(app.libraryDir, { withFileTypes: true })) {
    const dir = join(app.libraryDir, space.name, "sections");
    if (!space.isDirectory() || !existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter(f => f.endsWith(".md"))) {
      const file = join(dir, name), before = snapshot(file, file), text = before && currentSection(before.text);
      if (!text) continue;
      installPage(file, file, before, text);
      changed.push(relative(app.libraryDir, file));
    }
  }
  if (changed.length) commitLibrary(app.libraryDir, "system: 栏目文件改成新的写法", changed);
  return changed.length;
}
