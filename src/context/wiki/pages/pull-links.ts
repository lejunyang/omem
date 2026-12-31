import { changeHref, evidence, markdownLinks, replaceLinks } from "../../shared/addresses/markdown.ts";
import { sourceRange } from "../../shared/addresses/address.ts";
import { addressKey } from "../../shared/addresses/source.ts";

/** 聊天合并后，行号跟随对方原件的行映射。绝对地址保留原样，改名、同名都不重新猜目标。 */
export async function remapPageLines(body: string, range: (key: string, from: number, to: number) => Promise<[number, number] | undefined>) {
  if (!body.includes("omem:")) return body;
  const links = markdownLinks(body), changes = new Map<number, string>();
  for (const link of links) {
    const a = link.target;
    if (!a || !evidence(a)) continue;
    const lines = sourceRange(a.fragment);
    if (!lines?.from || !lines.to) continue;
    const next = await range(addressKey(a), lines.from, lines.to);
    if (!next || next[0] === lines.from && next[1] === lines.to) continue;
    const href = link.href.split("#")[0] + "#L" + next[0] + (next[0] === next[1] ? "" : "-L" + next[1]);
    changes.set(link.start, changeHref(link, href));
  }
  return replaceLinks(body, links, link => changes.get(link.start));
}
