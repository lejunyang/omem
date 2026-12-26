import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, iterate, one } from "../../../../core/db.ts";
import { listSpaces, relatedIds } from "../../../../core/spaces.ts";
import { accessibleSpaces } from "../../../../core/users.ts";
import { json, sha256 } from "../../../../core/util.ts";
import { archivedDays, archivedLines } from "../../../../context/search/search-archive.ts";
import type { SearchResult } from "../../../../context/search/search-log.ts";
import { readableSourceIds } from "../../../../kernel/identity/visibility.ts";
import { hiddenPrivate } from "../../../../kernel/identity/visibility/private.ts";

export type QueryGroup = "agent" | "user" | "name" | "symbol" | "none";
export const GROUPS: Record<QueryGroup, string> = { agent: "助手搜的词", user: "用户原话", name: "名字和编号", symbol: "代码符号", none: "库里没有答案" };
/** `spaces` null: everything the person may read. `from`: the record it was taken from. */
export type Query = { id: string; text: string; group: QueryGroup; spaces: string[] | null; userId: string; from?: string };

export const queryKey = (text: string) => text.trim().replace(/\s+/g, " ");
export const makeQuery = (q: Omit<Query, "id">): Query => ({ id: `q${sha256(JSON.stringify([q.group, queryKey(q.text), q.spaces, q.userId])).slice(0, 12)}`, ...q });

type Row = { text: string; space: string | null; spaces: string[] | null; from: string };
const COUNTS: Record<Exclude<QueryGroup, "none">, number> = { agent: 80, user: 40, name: 20, symbol: 20 };
const CODE_LIKE = /[a-z][A-Z]|_|\d/;
/** A ticket, a version, an order; not a date written without dashes. */
const NUMBERED = /[A-Za-z]{2,}-?\d{2,}|(?<!\d)(?!(?:19|20)\d\d[01]\d)\d{6,}/;

/**
 * Queries to measure retrieval with, from what the library itself has: words the assistant searched with, what people
 * asked in their own words, names and numbers out of titles, exported code names. The same library gives the same set.
 * What the library has no answer to cannot be found in it, so the caller gives those (`none`).
 */
export async function collectQueries(app: App, o: { userId: string; counts?: Partial<typeof COUNTS>; none?: string[] }): Promise<Query[]> {
  const { userId } = o, counts = { ...COUNTS, ...o.counts }, open = await accessibleSpaces(app, userId);
  const here = new Set((await listSpaces(app)).map((s) => s.id).filter((id) => !open || open.includes(id))), known = (space: string | null) => !!space && here.has(space);
  /** Where a turn in this space searches when it names none (kernel/tools/turn.ts). */
  const homes = new Map<string, string[]>();
  const homeOf = async (space: string) => homes.get(space) ?? homes.set(space, [space, ...await relatedIds(app, space)].filter(known)).get(space)!;
  const rows: Record<Exclude<QueryGroup, "none">, () => Row[] | Promise<Row[]>> = {
    agent: async () => seqFlatMap(await searched(app, userId), async ({ query, space, seen, run }) => {
      const at = space ?? seen[0] ?? null;
      if (at && !known(at)) return [];
      // It found things further off than its own space: it searched everywhere, or named another space.
      const home = at ? await homeOf(at) : [], wide = !at || seen.some((s) => known(s) && !home.includes(s));
      return [{ text: query, space: at, spaces: wide ? null : home, from: `run:${run}` }];
    }),
    user: async () => seqFlatMap(await asked(app, userId), async (m) => (known(m.space) ? [{ text: m.text, space: m.space, spaces: await homeOf(m.space), from: `msg:${m.id}` }] : [])),
    name: async () => seqMap((await named(app, userId)).filter((t) => known(t.space)), async (t) => ({ ...t, spaces: await homeOf(t.space) })),
    symbol: async () => seqMap((await all<{ name: string; space: string; source: string }>(app.db, `select name, space_id space, min(source_id) source from symbols
      where exported = 1 and length(name) between 5 and 60 group by space_id, name having count(*) <= 3`))
      .filter((s) => CODE_LIKE.test(s.name) && known(s.space)), async (s) => ({ text: s.name, space: s.space, spaces: await homeOf(s.space), from: `src:${s.source}` })),
  };
  const taken = await seqFlatMap(Object.entries(rows), async ([group, read]) => (counts[group as keyof typeof COUNTS]
    ? spread(await read(), counts[group as keyof typeof COUNTS]).map((r) => makeQuery({ text: r.text, group: group as QueryGroup, spaces: r.spaces, userId, from: r.from })) : []));
  return [...taken, ...(o.none ?? []).map((text) => makeQuery({ text, group: "none", spaces: null, userId }))];
}

/** `n` of them, the spaces taking turns so that a busy one does not fill the set; which ones, the text's hash says. */
function spread(rows: Row[], n: number): Row[] {
  const bySpace = new Map<string, Map<string, Row>>();
  for (const r of rows) {
    const text = queryKey(r.text), space = r.space ?? "";
    const list = bySpace.get(space) ?? bySpace.set(space, new Map()).get(space)!;
    if (text && !list.has(text)) list.set(text, r);
  }
  const lists = [...bySpace].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, m]) => [...m].map(([key, r]) => ({ r, at: sha256(key) })).sort((a, b) => (a.at < b.at ? -1 : 1)).map((x) => x.r));
  const out: Row[] = [], seen = new Set<string>();
  for (let i = 0; out.length < n && lists.some((l) => i < l.length); i++)
    for (const l of lists) {
      const r = l[i], key = r && queryKey(r.text);
      if (!r || seen.has(key) || out.length >= n) continue;
      seen.add(key);
      out.push(r);
    }
  return out;
}

type SearchRow = { query: string; run_id: string; user_id: string; results: string };
type Search = { query: string; run: string; space: string | null; seen: string[] };
async function searched(app: App, userId: string): Promise<Search[]> {
  const out: Search[] = [], spaces = new Map<string, string | null>();
  const take = async (r: SearchRow) => {
    if (r.user_id !== userId) return;
    if (!spaces.has(r.run_id)) spaces.set(r.run_id, (await one<{ space_id: string | null }>(app.db, "select space_id from runs where id = ?", r.run_id))?.space_id ?? null);
    out.push({ query: r.query, run: r.run_id, space: spaces.get(r.run_id)!, seen: [...new Set(json<SearchResult[]>(r.results, []).map((h) => h.space))] });
  };
  for (const day of archivedDays(app)) for (const line of archivedLines(app, day)) await take(JSON.parse(line));
  for await (const r of iterate<SearchRow>(app.db, "select query, run_id, user_id, results from search_log order by at")) await take(r);
  return out;
}

/** Their own messages: not a wake-up, a command, a tap on a card, or someone else's words told to the assistant. */
async function asked(app: App, userId: string) {
  return (await all<{ id: string; text: string; meta: string; space: string; person: string }>(app.db, `select m.id, m.text, m.meta, c.space_id space, c.user_id person
    from messages m join conversations c on c.id = m.conversation_id where m.role = 'user' and length(m.text) between 5 and 300`))
    .filter((m) => {
      const meta = json<Record<string, unknown>>(m.meta, {});
      return (meta.userId ?? m.person) === userId && !meta.wake && !meta.command && !meta.itemStepApproval && !meta.speaker && !m.text.startsWith("/");
    });
}

async function named(app: App, userId: string) {
  const sources = await all<{ id: string; space: string; title: string }>(app.db, "select id, space_id space, title from sources where deleted_at is null and kind in ('doc','note','web','meeting') and length(title) between 3 and 60");
  const readable = await readableSourceIds(app, userId, sources.map((s) => s.id)), hidden = await hiddenPrivate(app, userId, "page");
  const pages = (await all<{ id: string; space: string; title: string }>(app.db, "select id, space_id space, title from pages where length(title) between 3 and 60")).filter((p) => !hidden.has(p.id));
  return [...sources.filter((s) => readable.has(s.id)).map((s) => ({ ...s, from: `src:${s.id}` })), ...pages.map((p) => ({ ...p, from: `page:${p.id}` }))]
    // A numbered thing is looked up by its number, not by the whole title.
    .map((t) => ({ text: NUMBERED.exec(t.title)?.[0] ?? t.title, space: t.space, from: t.from }));
}
