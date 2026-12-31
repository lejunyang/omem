import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, parse, resolve, sep } from "node:path";
import { HttpError } from "../../../core/util.ts";

// 同一份目录可能由不同文件系统读取。碰到重名就停，不在接收方悄悄覆盖。
const key = (path: string) => path.normalize("NFC").toLowerCase();
const validPart = (part: string) => !!part && !/[<>:"\\|?*\x00-\x1f]|[. ]$/.test(part)
  && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) && part.toLowerCase() !== ".git";

export function bundleFiles() {
  const names = new Set<string>(), folders = new Set<string>(), files = new Map<string, string>();
  return {
    files,
    add(path: string, contents: string) {
      if (!path.split("/").every(validPart)) throw new HttpError(409, "导出路径含有不能跨系统使用的文件名，请先改名");
      const name = key(path), parts = name.split("/");
      const conflict = () => new HttpError(409, "导出时目录和文件重名，或两个路径仅大小写、字符组合不同，请先改名");
      if (folders.has(name) || names.has(name)) throw conflict();
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        if (names.has(dir)) throw conflict();
        folders.add(dir);
      }
      names.add(name);
      files.set(path, contents);
    },
  };
}

/** 非法文件名逐字符转义，文件重名仍由 bundleFiles 拒绝。 */
export function portableMaterialPath(path: string) {
  return path.split("/").map(part => {
    const safe = part.replace(/[<>:"\\|?*\x00-\x1f]|[. ]$/g, c => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));
    return validPart(safe) ? safe : "_" + safe;
  }).join("/");
}

/** 只允许读取根目录以下的普通文件，路径中不能经过符号链接。 */
export function checkedFile(root: string, path: string) {
  if (!path.split("/").every(p => p && p !== "." && p !== ".." && !/[\\:\0]/.test(p))) return;
  try {
    const file = join(realpathSync(root), path);
    if (realpathSync(file) !== file || !lstatSync(file).isFile()) return;
    return { file, text: readFileSync(file, "utf8") };
  } catch { return; }
}

export function exportDestination(out: string, library: string) {
  if (!out.trim()) throw new HttpError(400, "请给出新的导出目录");
  const path = resolve(out), into = lstatSync(path, { throwIfNoEntry: false });
  if (into && (!into.isDirectory() || readdirSync(path).length))
    throw new HttpError(409, "导出目录须为空目录或还不存在，不能是文件或符号链接");
  const tail = [];
  let ancestor = path;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    tail.unshift(parse(ancestor).base);
    ancestor = dirname(ancestor);
  }
  const target = join(realpathSync(ancestor), ...tail), root = realpathSync(library);
  if (target === root || target.startsWith(root + sep) || root.startsWith(target + sep))
    throw new HttpError(409, "导出目录不能与知识库重叠");
  return target;
}

/** 预检与落盘使用同一份文件清单。写完全部临时文件后再发布目录。 */
export function publishBundle(target: string, library: string, files: Map<string, string>) {
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  if (realpathSync(parent) !== parent) throw new HttpError(409, "导出目录已经变化");
  const tmp = mkdtempSync(join(parent, ".omem-export-"));
  try {
    for (const [path, contents] of files) {
      const file = join(tmp, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
    }
    if (exportDestination(target, library) !== target) throw new HttpError(409, "导出目录已经变化");
    renameSync(tmp, target);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return target;
}
