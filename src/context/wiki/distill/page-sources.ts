import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, iterate, one, setKv, tx } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { guessedKinds, type Origin } from "../origin.ts";
import { isWikiKnowledgePage } from "../pages/kind.ts";
import type { NominationRow } from "./nominations.ts";

/**
 * 按来源调整新页面的名额。来源 = 建页的运行种类 + 来由（有人问过 / 推测会用到）。
 *
 * 每天凌晨算一次每个来源的页面写成后 30 天内有没有被搜到、被打开（wiki 模块的夜间维护，module/data.ts），结果整份存下来，
 * 数据页直接读。推测来的某一类，两样都不到全部来源平均的一半，就收紧：它提名的新页面排在后面、一天最多占一半的写作批数，
 * 夜里补写重点文档也少写、只挑分数更高的。回到一半以上再放开。两个方向都要连着 HOLD_DAYS 天才变，避免来回跳。
 * 有人问过的永远不收紧；本人选了“不要收紧”的立刻放开。每次变化记一条审计，“变化记录”从那里读（loops/improve/evolution.ts）。
 */
const DAY = 86400_000;
const PERIOD = 30 * DAY;
/** 满 30 天的页面不到这么多，先不判断。 */
export const MIN_PAGES = 20;
/** 只看满 30 天的里面最近写的这么多页：收紧以后写的页面变好了，比例才跟得上。 */
const RECENT_PAGES = 100;
export const HOLD_DAYS = 7;
const KEY = "wiki_page_sources";

export type PageSource = {
  kind: string; origin: Origin;
  /** 算进比例的页面数，和里面被搜到、被打开的。 */
  pages: number; found: number; opened: number;
  /** 离能判断还差几页，或者够了页数还差几天。 */
  need: { pages: number } | { days: number } | null;
  tight: { since: string; why: string } | null;
  /** 从哪天起结论和现在的名额相反；连着够久才改。 */
  turning: string | null;
  /** 本人选了不要收紧。 */
  keep: boolean;
};
/** `average`: 数够的来源各算一份的平均，百分数；一个都不够时没有。 */
export type PageSources = { at: string; average: { found: number; opened: number } | null; sources: PageSource[] };

export const sourceKey = (s: Pick<PageSource, "kind" | "origin">) => `${s.kind}/${s.origin}`;
const percent = (n: number, of: number) => Math.round(1000 * n / of) / 10;

/** 上次算出来的结果；还没算过时没有。 */
export const pageSources = async (app: App) => json<PageSources | null>((await one<{ value: string }>(app.db, "select value from kv where key=?", KEY))?.value ?? null, null);
const save = (app: App, state: PageSources) => setKv(app.db, KEY, JSON.stringify(state));

/** 收紧了的来源，按建页的运行种类。只有推测来的会收紧。 */
export const tightKinds = async (app: App) => new Set(((await pageSources(app))?.sources ?? []).flatMap(s => s.tight ? [s.kind] : []));

type Written = { from: string; to: string; found: boolean; opened: boolean };

/** 现存知识页按来源分组，和写成后 30 天内有没有被回答搜到、被打开。 */
async function writtenPages(app: App, at: number) {
  const cutoff = new Date(at - PERIOD).toISOString();
  // 移动页面保留建页时间，按原路径找建页记录。同一毫秒写多次，只取第一笔。
  // 阅读和检索按现存路径和有效别名归属，已被其他页面占用的路径只算在现存页面上。
  type Row = { id: string; space_id: string; slug: string; kind: string; path: string; at: string; producer: string; origin: Origin; first_at: string | null; read_day: string | null };
  const paths = await all<Row>(app.db, `with paths as (
      select space_id, slug, slug as path from pages union all select space_id, slug, alias from page_aliases
    ), created as (
      select p.id, min(w.id) as write_id from pages p join paths x on x.space_id=p.space_id and x.slug=p.slug
      join page_writes w on w.space_id=p.space_id and w.slug=x.path and w.at=p.created_at
      group by p.id
    )
    select p.id,p.space_id,p.slug,p.kind,x.path,w.at,r.kind as producer,w.origin,h.first_at,
      (select min(d.day) from page_reads d where d.space_id=p.space_id and d.slug=x.path and d.day >= substr(w.at,1,10) and d.n>0) as read_day
    from created b join pages p on p.id=b.id join paths x on x.space_id=p.space_id and x.slug=p.slug
    join page_writes w on w.id=b.write_id join runs r on r.id=w.run_id
    left join search_seen h on h.ref='page:' || p.id
    where w.origin is not null and (x.path=p.slug or not exists(select 1 from pages live where live.id=p.space_id || '/' || x.path))
    order by r.kind, w.origin, w.at desc, p.id`);
  const byRef = new Map<string, Written>();
  const groups = new Map<string, { kind: string; origin: Origin; pages: Written[] }>();
  for (const p of paths) {
    if (!isWikiKnowledgePage(p.space_id, p.slug, p.kind)) continue;
    let page = byRef.get(`page:${p.id}`);
    if (!page) {
      const to = new Date(Date.parse(p.at) + PERIOD).toISOString();
      // search_log 的明细保留 90 天，search_seen 保留 results 里的首次命中。
      page = { from: p.at, to, found: !!p.first_at && p.first_at >= p.at && p.first_at < to, opened: false };
      byRef.set(`page:${p.id}`, page);
      const key = sourceKey({ kind: p.producer, origin: p.origin });
      const group = groups.get(key) ?? { kind: p.producer, origin: p.origin, pages: [] };
      group.pages.push(page);
      groups.set(key, group);
    }
    byRef.set(`page:${p.space_id}/${p.path}`, page);
    if (p.read_day && p.read_day < page.to.slice(0, 10)) page.opened = true;
  }
  const out = [...groups.values()].map(g => ({ ...g, matured: g.pages.filter(p => p.from <= cutoff).slice(0, RECENT_PAGES) }));
  const first = out.flatMap(g => g.matured.map(p => p.from)).sort()[0];
  if (!first) return out;
  for await (const log of iterate<{ at: string; results: string; opened: string }>(app.db,
    "select at,results,opened from search_log where purpose='answer' and at>=? and (results like '%page:%' or opened<>'[]')", first)) {
    const within = (ref: string) => { const page = byRef.get(ref); return page && log.at >= page.from && log.at < page.to ? page : null; };
    for (const { ref } of JSON.parse(log.results) as { ref: string }[]) { const page = within(ref); if (page) page.found = true; }
    for (const ref of JSON.parse(log.opened) as string[]) { const page = within(ref); if (page) page.opened = true; }
  }
  return out;
}

/** 每天算一次，收紧或放开各来源的名额。 */
export async function reviewPageSources(app: App, at = Date.now()) {
  const day = new Date(at).toISOString();
  const before = new Map(((await pageSources(app))?.sources ?? []).map(s => [sourceKey(s), s]));
  const counted = (await writtenPages(app, at)).map(({ kind, origin, pages, matured }) => {
    // 页数还不够时说差几页；页数够了、只是没满 30 天时，说第 20 页还要几天。
    const twentieth = pages.at(-MIN_PAGES);
    const need = matured.length >= MIN_PAGES ? null : twentieth ? { days: Math.ceil((Date.parse(twentieth.to) - at) / DAY) } : { pages: MIN_PAGES - pages.length };
    return { kind, origin, need, pages: matured.length, found: matured.filter(p => p.found).length, opened: matured.filter(p => p.opened).length };
  });
  const enough = counted.filter(s => !s.need);
  // 各来源各算一份：按页数合起来算，写得最多的那类会把平均拉到自己身上。
  const mean = (of: "found" | "opened") => enough.reduce((sum, s) => sum + s[of] / s.pages, 0) / enough.length;
  const average = enough.length ? { found: mean("found"), opened: mean("opened") } : null;
  const compared = (s: typeof counted[number]) =>
    `满 30 天的最近 ${s.pages} 页里，被搜到 ${percent(s.found, s.pages)}%、被打开 ${percent(s.opened, s.pages)}%；全部来源平均是 ${percent(average!.found, 1)}%、${percent(average!.opened, 1)}%`;
  const sources = await seqMap(counted, async (s): Promise<PageSource> => {
    const prev = before.get(sourceKey(s));
    const keep = prev?.keep ?? false, tight = prev?.tight ?? null;
    const still = { ...s, keep, tight, turning: null };
    if (s.need || s.origin !== "guess" || keep) return still;
    const low = s.found / s.pages < average!.found / 2 && s.opened / s.pages < average!.opened / 2;
    if (low === !!tight) return still;
    const turning = prev?.turning ?? day;
    if (Math.round((at - Date.parse(turning)) / DAY) < HOLD_DAYS) return { ...still, turning };
    const why = `${compared(s)}，${low ? "两样都不到一半" : "回到了一半以上"}，已经连着 ${HOLD_DAYS} 天`;
    await audit(app, "omem", low ? "wiki.source.tighten" : "wiki.source.loosen", sourceKey(s), { why });
    return { ...still, tight: low ? { since: day, why } : null };
  });
  const state: PageSources = { at: day, average: average && { found: percent(average.found, 1), opened: percent(average.opened, 1) }, sources };
  await save(app, state);
  return state;
}

/** 本人对一个来源选“不要收紧”，或者改回去。已经收紧的立刻放开；改回去以后重新看满 HOLD_DAYS 天。 */
export async function keepPageSource(app: App, actor: string, key: string, keep: boolean) {
  return tx(app.db, async () => {
    const state = await pageSources(app);
    const source = state?.sources.find(s => sourceKey(s) === key);
    if (!state || !source) throw new HttpError(404, "没有这个来源");
    if (source.origin !== "guess") throw new HttpError(400, "有人问过的本来就不收紧");
    if (keep && source.tight) await audit(app, actor, "wiki.source.loosen", key, { why: "你选了不要收紧" });
    Object.assign(source, { keep, turning: null, tight: keep ? null : source.tight });
    await save(app, state);
    return state;
  });
}

/**
 * 收紧了的来源提名的新页面：`last` 排在后面；`wait` 是它今天已经占满一半批数的，先不排。
 * 改已有页面的不受影响。本人让写的、上次缺材料现在补齐了的也不受影响：这两种等写时带着一句话（note），新提名没有。
 */
export async function slowNominations(app: App, rows: NominationRow[], at: number) {
  const tight = await tightKinds(app);
  const last = new Set<string>(), wait = new Set<string>();
  if (!tight.size) return { last, wait };
  const kindsOf = async (id: string) => (await one<{ target: string | null }>(app.db, "select target from distill_nominations where id = ?", id))?.target?.startsWith("page:")
    ? [] : (await guessedKinds(app, id)).filter(kind => tight.has(kind));
  // 一天的批数按账号分开算，占了几批也按账号数。
  const batches = new Map<string, number>(), key = (user: string | null, kind: string) => `${user ?? ""}\u0000${kind}`;
  for (const { user_id, input } of await all<{ user_id: string | null; input: string }>(app.db, "select user_id, input from runs where kind = 'distill' and created_at >= ?", new Date(at - DAY).toISOString())) {
    const { group, ids } = JSON.parse(input) as { group: string; ids: string[] };
    if (group === "page") for (const kind of new Set(await seqFlatMap(ids, kindsOf))) batches.set(key(user_id, kind), (batches.get(key(user_id, kind)) ?? 0) + 1);
  }
  // 向上取整：一天只写一批的，收紧以后还是有机会写。
  const half = Math.ceil(app.config.wiki.distill.writing.runsPerDay / 2);
  const users = new Map<string, string | null>();
  for (const n of rows) {
    if (n.note && !n.note.startsWith("page:")) continue;
    const kinds = await kindsOf(n.id);
    if (!kinds.length) continue;
    last.add(n.id);
    if (!users.has(n.space_id)) users.set(n.space_id, await spaceJobUser(app, n.space_id));
    if (kinds.some(kind => (batches.get(key(users.get(n.space_id)!, kind)) ?? 0) >= half)) wait.add(n.id);
  }
  return { last, wait };
}
