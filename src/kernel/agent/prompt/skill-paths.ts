import { lstatSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../../../core/util.ts";

/** Check every component below the library, including dangling links and Windows junctions. */
export function checkedSkillPath(root: string, parts: string[], kind: "file" | "directory") {
  for (const [i, part] of parts.entries()) {
    root = join(root, part);
    const st = lstatSync(root, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new HttpError(400, "技能路径不支持符号链接");
    const directory = i < parts.length - 1 || kind === "directory";
    if (st && !(directory ? st.isDirectory() : st.isFile()))
      throw new HttpError(400, "技能路径与已有文件或目录冲突");
  }
  return root;
}

export const skillPathKey = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;

/** Check the whole batch, including files a later entry would need as a directory. */
export function checkAttachmentPaths(paths: string[]) {
  const names = new Set(paths.map(skillPathKey));
  const conflict = () => new HttpError(400, "附属文件的路径重复或互相冲突");
  if (names.size !== paths.length) throw conflict();
  for (const name of names) {
    for (let pos = name.indexOf("/"); pos >= 0; pos = name.indexOf("/", pos + 1)) {
      if (names.has(name.slice(0, pos))) throw conflict();
    }
  }
  return names;
}
