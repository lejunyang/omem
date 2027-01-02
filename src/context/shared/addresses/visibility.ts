import type { App } from "../../../core/app.ts";
import { citeChangesIn, citedFooter } from "../../sources/links/cite-anchors.ts";
import type { Address } from "./address.ts";
import { changed, citeById, cut, evidence, markdownLinks, pieces, replaceLinks, withoutLines, type Change, type MarkdownLink } from "./markdown.ts";
import { evidenceFor, resolveAddress } from "./resolve.ts";
import { sourcesAt } from "./source.ts";

const UNREADABLE = "（引用已失效或本次不可见）";
const isAddress = (link: MarkdownLink) => link.href.startsWith("omem:");

/** 正文里这批人打得开的地址，材料和口径带上编号。 */
async function opened(app: App, links: readonly MarkdownLink[], readers: readonly string[], spaces?: readonly string[] | null) {
  const targets = new Map(links.flatMap(l => (isAddress(l) && l.target ? [[withoutLines(l.target), { ...l.target, fragment: undefined }] as [string, Address]] : [])));
  const open = new Map<string, string>([...await evidenceFor(app, [...targets.values()], readers, spaces)].map(([key, m]) => [key, m.id]));
  for (const [key, a] of targets) if (!evidence(a) && await resolveAddress(app, a, readers, spaces)) open.set(key, key);
  return (link: MarkdownLink) => link.target && open.get(withoutLines(link.target));
}

/** 可读路径可能包含原件标题。持久正文不变，在交给这次读者前去掉已撤回和超出阅读范围的地址。 */
export async function visibleAddresses(app: App, body: string, readers: readonly string[], spaces?: readonly string[] | null) {
  if (!body.includes("omem:")) return body;
  const links = markdownLinks(body), idOf = await opened(app, links, readers, spaces);
  return replaceLinks(body, links, link => (isAddress(link) && !idOf(link) ? UNREADABLE : undefined));
}

/**
 * 给助手看的正文：材料和口径的引用写成编号，和检索、记忆里的一样，都能用 read_source 打开。页面、画像和工作线仍是地址，读不到的只留说明。
 * `holder` 是这份正文的锚点（`page:<空间>/<路径>`），给了就写材料现在的行号，标出改了和删了的。
 * `held` 认评测冻结时留了副本的材料，原件不在了也能按编号读。
 * `reviewed` 只认本次由宿主核过的完整链接（含行段）。值为入口编号，或 false 表示该链接须遮住。
 */
export async function shownText(app: App, body: string, readers: readonly string[], spaces?: readonly string[] | null,
  { holder, footer = true, held, reviewed }: { holder?: string; footer?: boolean; held?: (id: string) => boolean | Promise<boolean>;
    reviewed?: ReadonlyMap<string, string | false> } = {}) {
  const links = body.includes("omem:") || reviewed?.size ? markdownLinks(body).filter(l => isAddress(l) || reviewed?.has(l.href)) : [];
  const idOf = await opened(app, links.filter(l => !reviewed?.has(l.href)), readers, spaces);
  const copies = held && await sourcesAt(app, links.flatMap(l => l.target ?? []));
  const hidden: Change[] = [], cites: Change[] = [];
  for (const link of links) {
    const copy = link.target && copies?.get(withoutLines(link.target));
    const id = reviewed?.get(link.href) ?? idOf(link) ?? (copy && await held!(copy) ? copy : undefined);
    if (!id) hidden.push({ at: link.start, end: link.end, text: UNREADABLE });
    else if (evidence(link.target)) cites.push(citeById(link, id));
  }
  // 读不到的引用先等长盖住，不说它后来改没改。
  const now = await citeChangesIn(app, holder, changed(body, hidden.map(h => ({ ...h, text: "x".repeat(h.end - h.at) }))));
  const changes = [...now.changes, ...cites], marked = now.flagged && now.kept;
  return {
    text: changed(body, [...changes, ...hidden]) + (marked && footer ? citedFooter(holder!) : ""),
    /** 有改了或删了、但引用时的内容还能读的。 */
    marked,
    /** 没有藏掉任何引用。 */
    whole: !hidden.length,
    /** 换过的地方，局部修改时按它把读到的原句对回原文。读不到的不在里面。 */
    changes,
  };
}

const labels = (text: string) => pieces(text, markdownLinks(text).filter(isAddress).map(l => ({ at: l.start, end: l.end, text: l.destination ? l.label : "…" })));

/** 摘要可能只取到半个链接。把地址从检索片段去掉，完整链接由读原文的入口核验。 */
export const excerptText = (text: string) => (text.includes("omem:") ? labels(text).map(p => p.text).join("") : text);

/** 检索片段对应的那段正文，链接是完整的，给助手看时再交给 shownText。片段前面可能还有一行摘要，对不上的部分照旧。 */
export function excerptSource(body: string, excerpt: string) {
  const parts = labels(body), text = parts.map(p => p.text).join("");
  for (let from = 0; from < excerpt.length; from = excerpt.indexOf("\n", from) + 1 || excerpt.length) {
    const said = excerpt.slice(from).replace(/^…|…$/g, ""), at = said ? text.indexOf(said) : -1, start = excerpt.indexOf(said, from);
    if (at >= 0) return excerpt.slice(0, start) + cut(parts, "text", at, at + said.length).map(p => p.raw).join("") + excerpt.slice(start + said.length);
  }
  return excerpt;
}
