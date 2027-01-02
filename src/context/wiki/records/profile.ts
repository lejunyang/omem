import type { App } from "../../../core/app.ts";
import { dbTurn } from "../../../core/db.ts";
import { localStamp } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { visibleRecords } from "../../shared/addresses/records.ts";
import { hrefFor, withRange } from "../../shared/addresses/address.ts";
import { recordHref, recordTag } from "../../shared/addresses/record.ts";
import { sourceForReaders } from "../../shared/addresses/resolve.ts";
import { sourceAddress } from "../../shared/addresses/source.ts";
import { recordText as plain } from "./text.ts";
import { parseLineRef, type LineRef } from "../../sources/findings.ts";
import { sourceText } from "../../sources/store.ts";

const groups = {
  person: { role: "角色与职责", works_on: "负责事项", key_in: "关键话题" },
  chat: { purpose: "群用途", kind: "群类型", topic: "近期话题", driver: "推动人" },
};

// visibleRecords 已经去掉原文中的链接。其余内容按普通文字排版，只有核实过的依据可以生成链接。
const literal = (s: string) => plain(s).replace(/[\\`*_{}[\]<>|~$&]/g, "\\$&");

/** 同一材料只核权和分行一次。保留已核实的链接，避免把多份群聊全文留到整页排完。 */
async function citationLinks(app: App, user: string, space: string, refs: string[]) {
  const grouped = new Map<string, LineRef[]>();
  for (const ref of new Set(refs)) {
    const range = parseLineRef(ref);
    if (!range) continue;
    const batch = grouped.get(range.sourceId) ?? [];
    batch.push(range);
    grouped.set(range.sourceId, batch);
  }
  const links = new Map<string, string>();
  for (const [id, ranges] of grouped) {
    const doc = await sourceForReaders(app, id, [user], [space]);
    if (!doc || doc.id !== id || doc.original.id !== id || doc.original.space_id !== space || doc.original.visibility !== "space") continue;
    const address = await sourceAddress(app, id);
    if (address && (address.space !== space || address.kind === "definitions" && !contextActive("definitions"))) continue;
    // 名称含联系方式、外部编号或无法唯一定位时，仍能凭受权的旧编号和原文行号回查。
    const readable = address && plain(address.path) === address.path ? address : null;
    if (!readable && !/^[\w-]+$/.test(id)) continue;
    const lines = (await sourceText(app, id)).split("\n");
    for (const { ref, from, to } of ranges) {
      if (to > lines.length || !lines.slice(from - 1, to).some(s => s.trim())) continue;
      const label = from === to ? from : `${from}–${to}`;
      const href = readable ? hrefFor(withRange(readable, from, to)) : `src:${id}#L${from}-L${to}`;
      links.set(ref, `[原文第 ${label} 行](${href})`);
    }
  }
  return links;
}

export async function profileDocument(app: App, user: string, space: string, tag: string): Promise<{
  body: string; updatedAt: string; title: string; href: string; id: string;
} | null> {
  if (!/^~[a-f0-9]{12}$/.test(tag) || !contextActive("pages")) return null;
  return dbTurn(async () => {
    if (!await can(app, user, "wiki.view", space)) return null;
    const records = await visibleRecords({ app, readers: [user], spaces: [space] }, "profiles", tag);
    if (records.length !== 1) return null;
    const { type, facts, key, title: name } = records[0];
    if (type === "line" || recordTag(space, "profiles", key) !== tag) return null;
    const citations = await citationLinks(app, user, space, facts.flatMap(f => f.refs));
    const sections: string[] = [];
    let updatedAt = "";
    for (const [aspect, heading] of Object.entries(groups[type])) {
      const entries: string[] = [];
      for (const fact of facts) {
        if (fact.aspect !== aspect) continue;
        const links = [...new Set(fact.refs)].map(r => citations.get(r));
        if (!links.length || links.some(link => !link)) continue;
        const topic = fact.topic && !fact.text.startsWith(fact.topic) ? `**${literal(fact.topic)}** · ` : "";
        entries.push(`- ${topic}${literal(fact.text)}  \n  ${localStamp(fact.updatedAt, app.config.timezone)} · ${links.join(" · ")}`);
        if (fact.updatedAt > updatedAt) updatedAt = fact.updatedAt;
      }
      if (entries.length) sections.push(`## ${heading}\n\n${entries.join("\n")}`);
    }
    if (!sections.length) return null;
    const title = plain(name);
    return { id: tag, title, href: recordHref(space, "profiles", title, key), updatedAt, body: sections.join("\n\n") };
  });
}
