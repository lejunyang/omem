import { markdownLinks } from "../../../../../src/context/shared/addresses/markdown.ts";
import { knowledgeTarget } from "../../../lib/wiki-references.ts";

type MemoryLink = { text: string; target?: { kind: "page"; space: string; slug: string; fragment?: string }; href?: string };

/** 记忆没有文件目录。只有旧式 Wiki 短链接能借用记忆所属空间，不能借用当前浏览的空间。 */
export function memoryLinks(text: string, space?: string) {
  const links: { start: number; end: number; part: MemoryLink }[] = [];
  if (!text.includes("[") && !text.includes("<omem:")) return links;
  for (const { start, end, href, syntax, label, raw, target } of markdownLinks(text, space ? { space, slug: "index" } : undefined)) {
    if (href.startsWith("wiki:") && target?.kind === "wiki") {
      const title = syntax === "wiki" && !raw.includes("|") ? target.path : label;
      links.push({ start, end, part: {
        text: title || target.path,
        target: { kind: "page", space: target.space, slug: target.path, fragment: target.fragment },
      } });
    } else if (href.startsWith("omem:")) {
      const link = knowledgeTarget(href);
      if (link) links.push({ start, end, part: { text: label || link.target.path, href: link.href } });
    }
  }
  return links;
}
