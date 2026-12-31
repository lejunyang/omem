import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { hrefFor, type Address } from "../../context/shared/addresses/address.ts";
import { changeHref, citationOf, evidence, markdownLinks, replaceLinks, withoutLines } from "../../context/shared/addresses/markdown.ts";
import { bindSourceAddress, disambiguatedAddress, sourceAt } from "../../context/shared/addresses/source.ts";
import { canonicalSourceId } from "../../context/sources/links/cite-anchors.ts";
import type { Pair } from "./rows.ts";

/** 先处理同一原件在两边都有的分享入口。撤销过的入口始终保留自己的身份。 */
async function moveEntries(app: App, { from, into }: Pair) {
  const entries = new Map<string, string>();
  for (const { old, kept } of await all<{ old: string; kept: string }>(app.db,
    `select a.id old, b.id kept from source_entries a join source_entries b on a.source_id=b.source_id
      where a.space_id=? and b.space_id=? and a.revoked_at is null and b.revoked_at is null`, from, into)) {
    entries.set(old, kept);
    await run(app.db, "update page_cites set entry_id=? where entry_id=?", kept, old);
    await run(app.db, "delete from source_entries where id=?", old);
  }
  await run(app.db, "update source_entries set space_id=? where space_id=?", into, from);
  return entries;
}

/** 原件已迁完，旧地址仍保留绑定。只迁移已知身份的引用，不用标题在目标空间猜原件。 */
export async function moveEvidence(app: App, pair: Pair) {
  const entries = await moveEntries(app, pair);
  const mapped = new Map<string, Address | null>();
  const destination = async (a: Address) => {
    const old = await sourceAt(app, a);
    if (!old) return null;
    const ref = entries.get(old) ?? await canonicalSourceId(app, old);
    const owner = await one<{ space_id: string }>(app.db,
      "select space_id from sources where id=? union all select space_id from source_entries where id=?", ref, ref);
    if (owner && owner.space_id !== pair.into) return null;
    // 原标题可能已改，跨空间页面不能因迁移得知新标题。重名或墓碑用短后缀保留旧称。
    const next = { ...a, space: pair.into };
    const address = await sourceAt(app, next) === ref ? next : disambiguatedAddress(next, ref);
    await bindSourceAddress(app, address, ref);
    return address;
  };
  return async (body: string) => {
    if (!body.includes("omem:") && !(entries.size && body.includes("src:"))) return body;
    const links = markdownLinks(body);
    for (const { target } of links) {
      if (target?.space !== pair.from || !evidence(target)) continue;
      const key = withoutLines(target);
      if (!mapped.has(key)) mapped.set(key, await destination(target));
    }
    return replaceLinks(body, links, link => {
      const a = link.target;
      if (a?.space === pair.from && evidence(a)) {
        const next = mapped.get(withoutLines(a));
        if (next) return changeHref(link, hrefFor({ ...next, fragment: a.fragment }));
      }
      if (entries.size && link.href.startsWith("src:")) {
        const c = citationOf(link);
        const kept = c && entries.get(c.ref);
        if (kept) return changeHref(link, link.href.replace(/^src:[^#]*/, "src:" + kept));
      }
    });
  };
}
