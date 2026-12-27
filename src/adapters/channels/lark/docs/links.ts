import type { App } from "../../../../core/app.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { DOC_URL, normalizeDocUrl, attrs, label, anchor } from "./content.ts";

// ---- linked docs ---------------------------------------------------------------------
type Link = { url: string; title: string };
type LocalDocs = ReadonlyMap<string, { id: string; title: string }>;

/** `<cite doc-id … file-type="wiki|docx|doc">` and plain doc links, by normalized URL. */
export function docLinks(text: string, origin: string, self: string) {
  const links = new Map<string, Link>();
  for (const m of text.matchAll(/<cite\b[^>]*?>\s*<\/cite>/g)) {
    const a = attrs(m[0]);
    const type = { wiki: "wiki", docx: "docx", doc: "docs" }[a["file-type"] ?? ""];
    if (!type || !a["doc-id"]) continue;
    const url = `${origin}/${type}/${a["doc-id"]}`;
    if (url !== self && !links.has(url)) links.set(url, { url, title: a.title || "飞书文档" });
  }
  for (const m of text.matchAll(DOC_URL)) {
    try {
      const url = normalizeDocUrl(m[0]).url;
      if (url !== self && !links.has(url)) links.set(url, { url, title: "" });
    } catch {}
  }
  return links;
}

/** A wiki page's child pages that are docs (other kinds stay where they are); errors leave the page without them. */
export async function childPages(app: App, url: string, origin: string, max: number, node: import("./lark-wiki.ts").WikiNode | null): Promise<Link[]> {
  try {
    const { wikiChildren, nodeUrl, isReadableNode } = await import("./lark-wiki.ts");
    if (!node?.hasChild || node.nodeType === "shortcut") return [];
    const { nodes } = await wikiChildren(app, node, max);
    return nodes.filter(isReadableNode).map((n) => ({ url: nodeUrl(origin, n), title: n.title }));
  } catch (e) {
    console.warn(`[omem] 读取飞书知识库子页面失败 ${url}：${(e as Error).message}`);
    return [];
  }
}

declare module "../../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    documentCopy: (app: App, spaceId: string, path: string, token: string, includeMoved: boolean) =>
      Promise<{ id: string; title: string; updated_at: string; meta: string } | undefined>;
  }
}

export async function findLarkDoc(app: App, spaceId: string, url: string, includeMoved = false) {
  const { token, type } = normalizeDocUrl(url);
  const lookup = extensions("documentCopy")[0];
  if (!lookup) throw new Error("材料查询未注册");
  return lookup(app, spaceId, `/${type}/${token}`, token, includeMoved);
}

/** Rewrite cites and doc links: local copies become `src:` links, the rest stay Feishu links. */
export function rewriteLinks(text: string, origin: string, local: LocalDocs) {
  const linkFor = (url: string, title: string) => {
    const l = local.get(url);
    return l ? anchor(`src:${l.id}`, label(title || l.title)) : anchor(url, label(title || "飞书文档"));
  };
  const out = text.replace(/<cite\b[^>]*?>\s*<\/cite>/g, (tag) => {
    const a = attrs(tag);
    const type = { wiki: "wiki", docx: "docx", doc: "docs" }[a["file-type"] ?? ""];
    if (type && a["doc-id"]) return linkFor(`${origin}/${type}/${a["doc-id"]}`, a.title ?? "");
    const kind = { sheets: "sheets", sheet: "sheets", bitable: "base", mindnote: "mindnotes", file: "file", slides: "slides" }[a["file-type"] ?? ""];
    if (kind && a["doc-id"]) return anchor(`${origin}/${kind}/${a["doc-id"]}`, label(a.title || "飞书文件"));
    return a.title ? label(a.title) : "";
  });
  return rewriteDocUrls(out, local);
}

/** Use the same whole-token lookup for the first import and for links filled in later. */
export function rewriteDocUrls(text: string, local: LocalDocs) {
  if (!local.size) return text;
  // <a href="feishu doc url"> → <a href="src:id">.
  let out = text.replace(/(<a\b[^>]*\bhref=")([^"]+)"/g, (whole, pre: string, href: string) => {
    try {
      const l = local.get(normalizeDocUrl(href.replace(/&amp;/g, "&")).url);
      return l ? `${pre}src:${l.id}"` : whole;
    } catch {
      return whole;
    }
  });
  // [text](feishu doc url) → [text](src:id); bare URLs → [title](src:id).
  out = out.replace(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (whole, text: string, href: string) => {
    try {
      const l = local.get(normalizeDocUrl(href).url);
      return l ? `[${text || label(l.title)}](src:${l.id})` : whole;
    } catch {
      return whole;
    }
  });
  out = out.replace(new RegExp(`(?<![(\\[<"])${DOC_URL.source}`, "g"), (href) => {
    try {
      const l = local.get(normalizeDocUrl(href).url);
      return l ? `[${label(l.title)}](src:${l.id})` : href;
    } catch {
      return href;
    }
  });
  return out;
}
