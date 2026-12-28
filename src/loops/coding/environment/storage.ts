import { accessSync, constants, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { App } from "../../../core/app.ts";

const inside = (file: string, root: string) => {
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};
export const executable = (file: string, root: string) => {
  try { accessSync(file, constants.X_OK); return inside(realpathSync(file), root) && lstatSync(realpathSync(file)).isFile(); } catch { return false; }
};

export function toolsDir(app: App, group: string) {
  const path = join(realpathSync(app.home), "coding-tools", group);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (realpathSync(path) !== path) throw new Error("工具缓存目录不能是符号链接。");
  return path;
}
