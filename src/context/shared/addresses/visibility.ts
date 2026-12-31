import type { App } from "../../../core/app.ts";
import { markdownLinks, replaceLinks, withoutLines } from "./markdown.ts";
import { resolveAddress } from "./resolve.ts";

/** 可读路径可能包含原件标题。持久正文不变，在交给这次读者前去掉已撤回和超出阅读范围的地址。 */
export async function visibleAddresses(app: App, body: string, readers: readonly string[], spaces?: readonly string[] | null) {
  if (!body.includes("omem:")) return body;
  const links = markdownLinks(body);
  const readable = new Map<string, boolean>();
  for (const { href, target } of links) {
    if (!href.startsWith("omem:") || !target) continue;
    const key = withoutLines(target);
    if (!readable.has(key)) readable.set(key,
      !!await resolveAddress(app, { ...target, fragment: undefined }, readers, spaces));
  }
  return replaceLinks(body, links, link => {
    if (link.href.startsWith("omem:") && (!link.target || !readable.get(withoutLines(link.target))))
      return "（引用已失效或本次不可见）";
  });
}

/** 摘要可能只取到半个链接。把地址从检索片段去掉，完整链接由读原文的入口核验。 */
export function excerptText(text: string) {
  if (!text.includes("omem://")) return text;
  return replaceLinks(text, markdownLinks(text), link =>
    link.href.startsWith("omem:") ? (link.destination ? link.label : "…") : undefined);
}
