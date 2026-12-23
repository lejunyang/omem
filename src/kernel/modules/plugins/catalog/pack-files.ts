// 场景包里不进清单、按目录认的两样：answers/<种类>/<id>.md（回答方式）和 outlines/<套>/<栏目>.md（收录提纲模板）。
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../../../core/app.ts";
import { answerKinds, checkAnswerFile } from "../../../agent/answer/files.ts";
import { extensions } from "../../extension-points.ts";

export type PackFile = { id: string; raw: string };
export type PackOutlineSet = { name: string; files: PackFile[] };

declare module "../../extension-points.ts" {
  interface ExtensionPoints {
    /** 提纲的栏目由 Wiki 模块读和检查。check 返回写坏的地方；export 是一个空间现在的提纲。 */
    packOutlines: { check(set: PackOutlineSet): string[]; export(app: App, spaceId: string): PackFile[] };
  }
}
export const checkPackOutlines = (set: PackOutlineSet) => extensions("packOutlines").flatMap((o) => o.check(set));
export const exportPackOutline = (app: App, spaceId: string) => extensions("packOutlines").flatMap((o) => o.export(app, spaceId));

/** 包里的一层目录。符号链接能指到本机任何地方，不跟（和技能一样）。 */
function entries(root: string, ...parts: string[]) {
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) return [];
  }
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
}
const markdown = (root: string, ...parts: string[]): PackFile[] => entries(root, ...parts)
  .filter((e) => e.isFile() && e.name.endsWith(".md"))
  .map((e) => ({ id: e.name.slice(0, -3), raw: readFileSync(join(root, ...parts, e.name), "utf8") }));

export const packAnswerFiles = (dir: string) => answerKinds.flatMap((kind) => markdown(dir, "answers", kind).map((f) => ({ kind, ...f })));
export const packOutlineSets = (dir: string): PackOutlineSet[] => entries(dir, "outlines")
  .filter((e) => e.isDirectory())
  .map((e) => ({ name: e.name, files: markdown(dir, "outlines", e.name) }));

/** 安装时报给本人的格式问题：写坏的文件不会写进知识库，也不列为可选。 */
export function packFileProblems(dir: string) {
  const answers = packAnswerFiles(dir).flatMap((f) => {
    try { checkAnswerFile(f.kind, f.id, f.raw); return []; }
    catch (e) { return [`answers/${f.kind}/${f.id}.md：${(e as Error).message}`]; }
  });
  return [...answers, ...packOutlineSets(dir).flatMap(checkPackOutlines)];
}
