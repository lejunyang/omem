import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { findSpace } from "../../../core/spaces.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { addressOf, hrefFor, hrefFrom, sourceRange, type Address, type PageBase } from "../../shared/addresses/address.ts";
import {
  changed, changeHref, citeById, markdownLinks, proseMask, replaceLinks, evidence, withoutLines, citationOf, type Citation, type MarkdownLink,
} from "../../shared/addresses/markdown.ts";
import { sourceAddress, sourcesAt } from "../../shared/addresses/source.ts";
import { evidenceFor, resolveAddress, sourceForReaders } from "../../shared/addresses/resolve.ts";
import { aliasTargets } from "../../sources/links/cite-anchors.ts";
import { liveId } from "../../../kernel/peers/live-citations.ts";
import { oldKey, type OldLinks } from "../planning/old-links.ts";
import { promotionReaders, teamPage } from "../proposals/links.ts";

type Readers = { readers: readonly string[]; spaces?: readonly string[] | null; old?: OldLinks };
export { citationOf } from "../../shared/addresses/markdown.ts";
const unavailable = () => new HttpError(400, "引用地址无法唯一定位或当前不可读，请在原空间重新检索并核对原文");

export function extractLinks(body: string, base?: PageBase): string[] {
  const out = new Set<string>();
  for (const { target, href } of markdownLinks(body, base)) {
    if (target?.kind === "wiki") {
      out.add(target.space === base?.space ? target.path : target.space + ":" + target.path);
    } else if (href.startsWith("wiki:")) {
      try { out.add(decodeURIComponent(href.slice(5).split("#")[0]).trim()); } catch { /* 残缺的转义不是目标 */ }
    }
  }
  return [...out];
}

/** 单页任务只给已经能打开的页面加入口。旧稿未改的页链仍按原有引用规则核对。 */
export async function checkNewPageLinks(app: App, base: PageBase, body: string, before: string | undefined, user: string, spaces: readonly string[] | null) {
  const checked = new Set(markdownLinks(before ?? "", base).map(l => l.href));
  let shared: boolean | undefined, readers: string[] | undefined;
  for (const { target, href } of markdownLinks(body, base)) {
    if (target?.kind !== "wiki" || checked.has(href)) continue;
    if (target.space === base.space && target.path === base.slug) continue;
    checked.add(href);
    shared ??= (await findSpace(app, base.space))?.kind !== "personal";
    const page = await resolveAddress(app, target, [user], spaces);
    if (page?.type !== "page" || shared && !await teamPage(app, page, readers ??= await promotionReaders(app, base.space)))
      throw new HttpError(409, `页链 ${href} 还不能在当前范围内打开。先用 read_page 核对已有页面。需要另写的内容先保留必要说明和原始依据，等新页发布后再链接。`);
  }
}

export function extractCites(body: string): Citation[] {
  const out: Citation[] = [];
  for (const link of markdownLinks(body)) {
    const c = citationOf(link);
    if (c) out.push(c);
  }
  for (const m of proseMask(body).matchAll(/(?<!\]\()\bsrc:(fed_[a-f0-9]{24})(?:#L(\d+)(?:-L?(\d+))?)?(?![\w-])/g))
    out.push({ ref: m[1], lineStart: m[2] ? Number(m[2]) : null, lineEnd: m[2] ? Number(m[3] ?? m[2]) : null });
  return out;
}

/** 新地址在检查、草稿和权限判断时引用确定的原件。由外部同步的原文无法解析时保留原样。 */
export async function evidenceText(app: App, body: string, audience?: Readers) {
  if (!body.includes("omem:")) return body;
  const links = markdownLinks(body), cited: Address[] = [];
  const retained = new Map<number, string>();
  for (const link of links) {
    const { href, target } = link;
    if (!href.startsWith("omem:")) continue;
    // 旧页核过的行段按本次链接认，不能给同一份材料的其他行复用。
    const cite = audience?.old && citationOf(link);
    const prior = cite && audience?.old?.get(oldKey(cite));
    if (prior) { retained.set(link.start, prior.id); continue; }
    if (target && addressOf(href) && (!evidence(target) || sourceRange(target.fragment))) {
      if (evidence(target)) cited.push(target);
      else if (target.kind !== "wiki" && audience && !await resolveAddress(app, target, audience.readers, audience.spaces)) throw unavailable();
    } else if (audience) throw unavailable();
  }
  const ids = audience ? new Map([...await evidenceFor(app, cited, audience.readers, audience.spaces)].map(([key, m]) => [key, m.id]))
    : await sourcesAt(app, cited);
  if (audience && cited.some(a => !ids.has(withoutLines(a)))) throw unavailable();
  // 并掉的旧编号换成留下的那份，没给受众时也一样，前后两版才比得上。
  const kept = audience ? undefined : await aliasTargets(app, [...ids.values()]);
  return changed(body, links.flatMap(l => {
    const id = retained.get(l.start) ?? (l.target && ids.get(withoutLines(l.target)));
    return id ? citeById(l, kept?.get(id) ?? id) : [];
  }));
}

/**
 * 局部修改时，没动过的链接照文件里原来的写法存：先认整行没变的，再认同一处引用。
 * 不然改一个字，别处的旧编号、双括号和改过名的路径都会跟着换一遍。
 */
async function asWritten(app: App, was: string) {
  const raw = markdownLinks(was), text = await evidenceText(app, was), written = new Map<string, string>();
  for (const [i, link] of markdownLinks(text).entries()) for (const key of [inLine(text, link), link.raw])
    if (!written.has(key)) written.set(key, raw[i].raw);
  return (body: string, link: MarkdownLink) => written.get(inLine(body, link)) ?? written.get(link.raw);
}
const inLine = (text: string, { start, raw }: MarkdownLink) =>
  raw + "\n" + text.slice(text.lastIndexOf("\n", start - 1) + 1).split("\n", 1)[0];

/** 写作时允许用原有编号交稿。落盘前对每个引用核权并转换一次，未发布的草稿继续持有稳定身份。`was`：只改几处时，文件里的上一版。 */
export async function publishedText(app: App, base: PageBase, body: string, audience: Readers, was?: string) {
  const links = markdownLinks(body, base), written = was === undefined ? undefined : await asWritten(app, was);
  const paths = new Map<string, Address | null>();
  const spaces = new Set<string>([base.space]);
  const absent = new Set<string>();
  const { resolveSourceRef } = await import("./storage.ts");
  for (const link of links) {
    const { target: a } = link;
    if (!a && /^(?:\.\.?\/|\/)[^?#]*\.md(?:[?#]|$)/.test(link.href))
      throw new HttpError(400, "页链超出 Wiki 根目录或路径格式有误，请从当前页面所在目录计算");
    if (a?.kind === "wiki" && audience.old?.has(link.href)) continue;
    if (a?.kind === "wiki" && !spaces.has(a.space)) {
      if (absent.has(a.space) || !await findSpace(app, a.space)) {
        absent.add(a.space);
        const page = await resolveAddress(app, a, audience.readers, audience.spaces);
        if (page?.type !== "page" || page.space === a.space) throw unavailable();
        link.target = { ...a, space: page.space, path: page.slug };
        continue;
      }
      if (audience.spaces && !audience.spaces.includes(a.space)) throw unavailable();
      for (const reader of audience.readers) if (!await can(app, reader, "wiki.view", a.space)) throw unavailable();
      spaces.add(a.space);
    }
    const c = citationOf(link);
    if (!c || liveId(c.ref) || paths.has(c.ref) || audience.old?.has(oldKey(c))) continue;
    // 老的路径简写只在当前空间内转换。保留无法核实的旧写法，不通过别的空间猜目标。
    const s = await resolveSourceRef(app, base.space, c.ref, true);
    const ref = s?.entryId ?? s?.id;
    const allowed = ref ? await sourceForReaders(app, ref, audience.readers, audience.spaces) : null;
    if (!allowed) { paths.set(c.ref, null); continue; }
    if (allowed.id === allowed.original.id && allowed.original.visibility !== "space" &&
      (await findSpace(app, base.space))?.kind !== "personal") throw unavailable();
    // 受众依赖分享入口。不要把显式原件换成另一个入口，也不要把入口换回原件。
    paths.set(c.ref, await sourceAddress(app, allowed.id));
  }
  return replaceLinks(body, links, link => {
    const same = written?.(body, link);
    if (same !== undefined) return same;
    if (link.target?.kind === "wiki") return audience.old?.has(link.href) ? undefined : changeHref(link, hrefFrom(link.target, base));
    const c = citationOf(link), a = c && paths.get(c.ref);
    const kept = c && audience.old?.get(oldKey(c));
    if (kept) return changeHref(link, kept.href);
    if (!c || !a) return;
    const fragment = link.href.split("#")[1];
    return changeHref(link, hrefFor({ ...a, fragment }));
  });
}

/** 页链会随源页和目标页分别移动。仅改写在正文中实际可点击的目标。 */
export function rewriteLinks(body: string, here: string,
  moved: { space: string; into?: string; map: Map<string, string>; from?: string; to?: string }): string {
  const before = { space: here, slug: moved.from ?? "index" };
  const after = { space: here === moved.space && moved.into ? moved.into : here, slug: moved.to ?? before.slug };
  return replaceLinks(body, markdownLinks(body, before), link => {
    const a = link.target;
    if (a?.kind !== "wiki") return;
    const next = a.space === moved.space ? moved.map.get(a.path) : undefined;
    if (!next && before.space === after.space && before.slug === after.slug) return;
    const newSpace = next ? moved.into ?? a.space : a.space;
    const target = { ...a, space: newSpace, path: next ?? a.path };
    if (!link.href.startsWith("wiki:")) return changeHref(link, hrefFrom(target, after));
    if (!next) return;
    const explicit = link.href.slice(5).split("#")[0].includes(":");
    const raw = (newSpace !== after.space || explicit ? newSpace + ":" : "") + next;
    if (link.syntax === "wiki") return link.raw.replace(/^(\[\[)[^#|\]]+/, (_, open) => open + raw);
    return changeHref(link, "wiki:" + raw + (a.fragment ? "#" + a.fragment : ""));
  });
}
