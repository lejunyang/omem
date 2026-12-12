import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { truncate } from "../../../core/util.ts";

/** The same problem in other runs reads the same: ids, hashes, numbers and the home folder are blanked out. */
export function troubleSignature(line: string, home = homedir()) {
  let real = home;
  try { real = realpathSync(home); } catch { /* a home that is gone reads as given */ }
  return truncate(line.split(real).join("~").split(home).join("~")
    .replace(/\b(?:Bearer\s+|sk-|gh[pousr]_|xox[baprs]-)[A-Za-z0-9._~+\/-]+/gi, "<secret>")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<secret>")
    .replace(/(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)[^\s/\\]+/gi, "~")
    .replace(/\br0m[a-z0-9]{10,}\b/g, "<run>")
    .replace(/\bturn-[A-Za-z0-9]{6}\b/g, "turn-*")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<id>")
    .replace(/\d+/g, "N")
    .replace(/\s+/g, " ").trim(), 200);
}
