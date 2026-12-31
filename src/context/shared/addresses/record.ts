import { sha256 } from "../../../core/util.ts";
import { hrefFor } from "./address.ts";
import { redactLinks } from "./markdown.ts";

export const recordLabel = (s: string) => redactLinks(s).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
export const recordTag = (space: string, kind: "profiles" | "lines", key: string) =>
  "~" + sha256(JSON.stringify([space, kind, key])).slice(0, 12);

/** 名称供人识别。短后缀只在已获准的记录里消歧，不能凭后缀授予读取权限。 */
export function recordHref(space: string, kind: "profiles" | "lines", title: string, key: string) {
  const name = recordLabel(title).replace(/[\\/]/g, "-") || "未命名";
  const group = kind === "profiles" ? key.startsWith("chat:") ? "群聊/" : "人物/" : "";
  return hrefFor({ space, kind, path: group + Array.from(name).slice(0, 120).join("") + recordTag(space, kind, key) });
}
