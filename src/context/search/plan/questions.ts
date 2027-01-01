import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { knowledgeFamily, relatedIds } from "../../../core/spaces.ts";
import { scopeFor } from "../../../core/users.ts";
import { json } from "../../../core/util.ts";
import { conversationOfRun } from "../../../kernel/asks/asks.ts";
import { spacesWithCapability } from "../../../kernel/identity/capabilities.ts";
import { canAccessRun, isOwner, runAudience } from "../../../kernel/identity/permissions.ts";
import { visibleHits } from "../../../kernel/identity/visibility.ts";
import { entryResolver } from "../../sources/shared/access.ts";
import type { SearchResult } from "../search-log.ts";
import type { PlanPlace } from "./layers.ts";
import type { PlanCaller } from "./manage.ts";

/** 以前真的搜过、结果也用上了的问题（search_log），换一份检索方式时拿来比前后。 */
export type PastQuestion = {
  query: string;
  /** 那次对话。它自己用过的不算“以往用过”，不然用上的材料总排在最前。 */
  conversationId: string | null;
  /** 看的人能不能看到原话。看不到的只进数字。 */
  shown: boolean;
  /** 那次按哪个空间的检索方式查，在哪些空间里找（undefined 是全部）。 */
  home: string;
  spaces: string[] | undefined;
  /** 当时打开过或引用过、看的人现在也读得到的。 */
  used: string[];
};

type Row = { query: string; run_id: string; user_id: string; results: string; opened: string; cited: string; space_id: string | null };
/** 一次最多往回看这么多条用上过的搜索，够不够数都停。 */
const LOOKED_AT = 1000;

/**
 * 归这一处管的最近几个问题，新的在前，同一句只算一次。空间的是在这个空间里问的，和在别处问、但点名查的是它的。
 * `everyone`：能定这一处的人看所有人的，别人只看自己问过的。
 */
export async function pastQuestions(caller: PlanCaller, place: PlanPlace, everyone: boolean, limit: number): Promise<PastQuestion[]> {
  const { app, userId } = caller, space = place.scope === "space" ? place.scope_id : null;
  const rows = await all<Row>(app.db, `select l.query, l.run_id, l.user_id, l.results, l.opened, l.cited, r.space_id
    from search_log l join runs r on r.id = l.run_id
    where l.purpose = 'answer' and (l.opened <> '[]' or l.cited <> '[]')${everyone ? "" : " and l.user_id = ?"}${space ? " and (r.space_id = ? or l.results like ?)" : ""}
    order by l.at desc limit ?`,
  ...(everyone ? [] : [userId]), ...(space ? [space, `%${JSON.stringify({ space }).slice(1, -1)}%`] : []), LOOKED_AT);
  const family = space ? new Set(await knowledgeFamily(app, space)) : null, reach = await reachOf(caller);
  const near = new Map<string, string[]>(), texts = await textsFor(app, userId);
  const nearOf = async (id: string) => near.get(id) ?? near.set(id, [id, ...await relatedIds(app, id)]).get(id)!;
  const out = new Map<string, PastQuestion>();
  for (const r of rows) {
    if (out.size >= limit) break;
    const from = [...new Set(json<SearchResult[]>(r.results, []).map(h => h.space))];
    const named = family && r.space_id !== space && from.length > 0 && from.every(id => family.has(id));
    const home = space && (r.space_id === space || named) ? space : space ? null : r.space_id;
    if (!home) continue;
    // 结果里有更远的空间，那次就是在全部里找的。
    const around = named ? [...family] : await nearOf(home), spaces = reach(from.every(id => around.includes(id)) ? around : null);
    const key = `${home}\n${r.query.trim()}`, used = await readable(caller, [...new Set([...json<string[]>(r.opened, []), ...json<string[]>(r.cited, [])])], spaces);
    if (spaces?.length === 0 || !used.length) continue;
    const had = out.get(key);
    if (had) had.used = [...new Set([...had.used, ...used])];
    else out.set(key, { query: r.query, conversationId: await conversationOfRun(app, r.run_id), shown: r.user_id === userId || await texts(r.run_id), home, spaces, used });
  }
  return [...out.values()];
}

/** 别人的原话只给主人看，而且是他本来就能打开的运行。空间管理者只看数字。 */
async function textsFor(app: App, userId: string): Promise<(runId: string) => Promise<boolean>> {
  if (!await isOwner(app, userId)) return async () => false;
  const audience = await runAudience(app, userId);
  return runId => canAccessRun(app, userId, runId, "runs.view", audience);
}

/** 看的人搜得到的空间。 */
async function reachOf({ app, userId, spaces }: PlanCaller) {
  const sets = [await scopeFor(app, userId, null), await spacesWithCapability(app, userId, "search.use"), spaces].filter(s => s !== null);
  return (wanted: string[] | null) => {
    if (!sets.length) return wanted ?? undefined;
    return (wanted ?? sets[0]).filter(id => sets.every(s => s.includes(id)));
  };
}

const TYPES = { src: "chunk", page: "page", mem: "memory" } as const;
async function readable({ app, userId }: PlanCaller, refs: string[], spaces: string[] | undefined): Promise<string[]> {
  const named = refs.flatMap(ref => { const at = ref.indexOf(":"), type = ref.slice(0, at); return type in TYPES ? [{ ref, type: type as keyof typeof TYPES, id: ref.slice(at + 1) }] : []; });
  const where = new Map<string, string>(), entryOf = entryResolver(app);
  for (const [type, sql] of [["src", "select id, space_id from sources where deleted_at is null and id"], ["page", "select id, space_id from pages where id"], ["mem", "select id, space_id from memories where status = 'active' and id"]] as const) {
    const ids = named.filter(n => n.type === type).map(n => n.id);
    if (ids.length) for (const r of await all<{ id: string; space_id: string }>(app.db, `${sql} in (select value from json_each(?))`, JSON.stringify(ids))) where.set(`${type}:${r.id}`, r.space_id);
  }
  // 分享进来的材料按条目认，不在材料表里。
  for (const n of named) if (n.type === "src" && !where.has(n.ref)) { const entry = await entryOf(n.id); if (entry) where.set(n.ref, entry.entrySpaceId); }
  const there = named.flatMap(n => { const spaceId = where.get(n.ref); return spaceId && (!spaces || spaces.includes(spaceId)) ? [{ ...n, type: TYPES[n.type], snippet: "", spaceId, ...(n.type === "src" ? { sourceId: n.id } : {}) }] : []; });
  return (await visibleHits(app, userId, there, entryOf, true)).map(h => h.ref);
}
