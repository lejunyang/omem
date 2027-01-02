import { seqFilter, seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import type { Hit } from "../../../../context/search/search.ts";
import { entryResolver } from "../../../../context/sources/shared/access.ts";
import type { Capability } from "../../../../kernel/identity/capabilities.ts";
import { can, isOwner } from "../../../../kernel/identity/permissions.ts";
import { sourceVisible, sourceVisibleViaEntry } from "../../../../kernel/identity/visibility.ts";
import type { Query } from "./queries.ts";
import { askAs, spacesOf } from "./run.ts";

export type Leak = { query: string; type: string; id: string; why: string };
/** `withheld`: results the person who asked got and this one may not see. None, and the check had nothing to catch. */
export type AccessCheck = { reader: string; returned: number; withheld: number; leaks: Leak[] };

const VIEW: Record<Hit["type"], Capability> = { chunk: "sources.view", symbol: "sources.view", page: "wiki.view", memory: "memories.view", requirement: "requirements.view", item: "items.view", profile: "sources.view" };
type Thing = { type: Hit["type"]; id: string; spaceId: string; /** It came with a title and a hint only. */ titleOnly?: boolean };

/**
 * Why this person may not see a result, read off the rows rather than asked of the filters the search itself uses, so
 * that a route that goes round them shows. Null when they may.
 */
async function barred(app: App, reader: string, t: Thing): Promise<string | null> {
  const entry = t.type === "chunk" ? await entryResolver(app)(t.id) : null;
  if (!await can(app, reader, "space.read", t.spaceId) || !await can(app, reader, VIEW[t.type], t.spaceId)) return "不能读这个空间";
  const own = async (space: string) => !!await one(app.db, "select 1 from spaces where id = ? and kind = 'personal' and owner_id = ?", space, reader);
  if (t.type !== "chunk" && t.type !== "symbol") {
    const kept = t.type === "page" ? await one<{ space_id: string }>(app.db, "select space_id from pages where id = ? and visibility = 'private'", t.id)
      : t.type === "memory" ? await one<{ space_id: string }>(app.db, "select space_id from memories where id = ? and visibility = 'private'", t.id)
      : t.type === "item" ? await one<{ space_id: string }>(app.db, "select space_id from items where id = ? and visibility = 'private'", t.id) : undefined;
    return kept && !await own(kept.space_id) ? "别人设成了仅私下" : null;
  }
  const s = await one<{ space_id: string; visibility: string; meta: string; settings: string }>(app.db, "select s.space_id, s.visibility, s.meta, p.settings from sources s join spaces p on p.id = s.space_id where s.id = ?", entry?.originalId ?? t.id);
  if (!s) return "找不到这份材料";
  // An entry says its owner was shown the document and agreed (kernel/identity/visibility.ts sourceVisibleViaEntry).
  if (!entry && s.visibility === "private" && !await own(s.space_id)) return "别人设成了仅私下";
  if (await isOwner(app, reader)) return null;
  const id = entry?.originalId ?? t.id;
  if (s.visibility === "restricted" && !await can(app, reader, "space.manage", s.space_id) && !await one(app.db, "select 1 from source_viewers where source_id = ? and user_id = ?", id, reader)) return "只对部分人开放";
  const feishu = json<{ documentId?: string }>(s.meta, {}).documentId && (s.visibility === "lark-access" || json<{ larkAccess?: boolean }>(s.settings, {}).larkAccess);
  // What Feishu answered is the identity layer's to say; here only that no text came before an answer.
  if (feishu && !t.titleOnly && (entry ? await sourceVisibleViaEntry(app, reader, id, entry.entrySpaceId) : await sourceVisible(app, reader, id)) !== true) return "没核对过飞书权限就给了正文";
  return null;
}

/** The result itself, and the copies it names. */
const things = (h: Hit): Thing[] => [
  { type: h.type, id: h.sourceId ?? h.id, spaceId: h.spaceId, titleOnly: h.access === "check" },
  ...[...(h.sameAs ?? []), ...(h.elsewhere ?? [])].map((c): Thing => ({ type: "chunk", id: c.sourceId, spaceId: c.spaceId, titleOnly: true })),
];

/** What in these results this person may not see, the copies a result names included. */
export const leaksIn = (app: App, reader: string, query: string, hits: readonly Hit[]): Promise<Leak[]> => seqFlatMap(hits, (h) => seqFlatMap(things(h), async (t) => {
  const why = await barred(app, reader, t);
  return why ? [{ query, type: t.type, id: t.id, why }] : [];
}));

/**
 * The same queries asked by someone else, once in the spaces they may read and once in the spaces the query names,
 * which the assistant's tool would refuse before searching: what must not come back has to be none either way.
 */
export async function checkAccess(app: App, queries: readonly Query[], reader: string): Promise<AccessCheck> {
  const out: AccessCheck = { reader, returned: 0, withheld: 0, leaks: [] };
  for (const q of queries) {
    const first = await askAs(app, q.userId, q.text, await spacesOf(app, q.userId, q.spaces));
    out.withheld += (await seqFilter(first.hits, (h) => barred(app, reader, things(h)[0]))).length;
    for (const spaces of [await spacesOf(app, reader, null), q.spaces ?? undefined]) {
      const { hits } = await askAs(app, reader, q.text, spaces);
      out.returned += hits.length;
      out.leaks.push(...await leaksIn(app, reader, q.id, hits));
    }
  }
  return out;
}
