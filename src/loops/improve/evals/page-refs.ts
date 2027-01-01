import { markdownLinks } from "../../../context/shared/addresses/markdown.ts";

/** 保留答题时写下的空间和路径。是否能读到当时的版本，由收题和回放分别核对。 */
export function citedPages(answer: string, space: string) {
  const pages = new Set<string>();
  // 只有旧 wiki: 链接需要默认空间。回答没有所在页，不能推算相对路径。
  for (const { target } of markdownLinks(answer, { space, slug: "" })) {
    if (target?.kind === "wiki") pages.add(`${target.space}/${target.path}`);
  }
  return pages;
}
