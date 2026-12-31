import { addressOf, encodePath, hrefFor, sourceRange, withRange, type PageBase } from "../../../src/context/shared/addresses/address.ts";
import { changeHref, markdownLinks, proseMask, replaceLinks } from "../../../src/context/shared/addresses/markdown.ts";

/** Only expand omem's shorthand in prose. Leave ordinary Markdown links for Marked. */
export function legacyReferences(body: string) {
  if (body.includes("[[")) {
    body = replaceLinks(body, markdownLinks(body), link => link.syntax === "wiki"
      ? changeHref(link, "wiki:" + encodeURIComponent(link.href.slice(5))) : undefined);
  }
  if (!/(?:src|mem|msg):/.test(body)) return body;
  const mask = proseMask(body);
  return body.replace(/(^|[\s（，,、：:。；;]|(?<!\])\()((?:mem|msg):[a-z0-9]{8,}|src:[\w-]{8,}(#L\d+(?:-L?\d+)?)?(?![\w#)\]-]))/g,
    (raw, pre: string, ref: string, at: string | undefined, offset: number) => {
      if (mask[offset + pre.length] !== ref[0]) return raw;
      const label = ref.startsWith("mem:") ? "记忆" : ref.startsWith("msg:") ? "消息" : "原文" + (at ? " " + at.slice(1) : "");
      return `${pre}[${label}](${ref})`;
    });
}

/** undefined keeps the regular Markdown/code handling. null is a malformed internal link. */
export function knowledgeTarget(href: string, base?: PageBase) {
  const pageLink = base && !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(href) && /^[^?#]+\.md(?:[#?]|$)/.test(href);
  if (!pageLink && !/^omem:/i.test(href)) return;
  const target = addressOf(href, base);
  if (!target || ((target.kind === "sources" || target.kind === "definitions") && !sourceRange(target.fragment))) return null;
  if (target.fragment && (target.kind === "profiles" || target.kind === "lines")) return null;
  return { href: hrefFor(target), target };
}

export const pageHref = (space: string, slug: string, fragment?: string) =>
  hrefFor({ kind: "wiki", space, path: slug, fragment });

/** Copy a checked path. A stale or invalid range must not point to unrelated lines. */
export function copyHref(href?: string, span?: { from?: number; to?: number } | null, lines?: number) {
  const link = href && knowledgeTarget(href);
  if (!link) return;
  const { target } = link;
  if (target.kind !== "sources" && target.kind !== "definitions" || span?.from == null) return link.href;
  const { from, to = from } = span;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || lines != null && to > lines) return link.href;
  return hrefFor(withRange(target, from, to));
}

export function pageRoute(space: string, slug: string, fragment?: string) {
  return `/wiki/${encodeURIComponent(space)}/${encodePath(slug)}` + (fragment ? "#" + encodeURIComponent(fragment) : "");
}

/** A moved or repeated heading is not evidence for another section with a similar name. */
export function headingFor<T extends { id: string; textContent: string | null }>(headings: T[], fragment: string) {
  const exact = headings.filter(h => h.textContent?.trim() === fragment);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const normalized = (s: string) => s.trim().toLowerCase().replace(/\s+/g, "-");
  const slug = normalized(fragment);
  const matches = headings.filter(h => h.id === fragment || normalized(h.textContent ?? "") === slug);
  return matches.length === 1 ? matches[0] : undefined;
}
