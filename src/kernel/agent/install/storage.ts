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

/** Never expose the installation root or a different person's login to a child process. */
export function privateDirectory(root: string, ...parts: string[]) {
  let dir = realpathSync(root);
  for (const part of parts) {
    dir = join(dir, part);
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) throw new Error("命令目录不可用");
  }
  return dir;
}
