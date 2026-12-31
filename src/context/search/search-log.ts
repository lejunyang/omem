import { createHash, randomUUID } from "node:crypto";
import type { App } from "../../core/app.ts";
import { all, iterate, run, one, tx } from "../../core/db.ts";
import { now } from "../../core/util.ts";
import { conversationOfRun } from "../../kernel/asks/asks.ts";
import { runDataSince } from "../../kernel/base/retention.ts";
import { wikiKnowledgePageIds } from "../wiki/checks.ts";
import { setOff, type SetOff } from "../../kernel/agent/run/set-off.ts";
import { isSearchAnswer } from "./answer.ts";
import { extractLinks } from "../wiki/store.ts";
import type { Hit } from "./search.ts";
import { type Candidate, type CandidateKind, keepCandidates, settleCandidates } from "./candidates.ts";
import { archiveSearches } from "./search-archive.ts";
import { searchRun } from "./trace.ts";
import { recordUses } from "./uses/uses.ts";

export type SearchResult = { list?: "entry" | "related"; revision?: string; kind: Hit["type"]; ref: string; space: string; rank: number; score: number; via: string[]; lineStart?: number; lineEnd?: number };
type Entry = { id: string; refs: Set<string>; opened: Set<string>; other: Set<string> };
type Turn = {
  userId: string; spaceId: string | null; spaces: number; recent: Entry[]; cited: Set<string>; opened: Set<string>;
  /** Someone waits for its answer: its searches go into the log. A rule's run and a flow's stage only leave what they used. */
  answers: boolean;
  /** What later questions put alike are told of (uses/uses.ts): the first searches, and the materials opened. None for a guest: whoever asks from outside does not shape what members find. */
  uses: { conversationId: string | null; texts: Set<string>; opened: Set<string>; /** What was asked or reported, and where. */ about?: SetOff } | null;
};
/** Searches of one turn kept for later questions. */
const USE_TEXTS = 6;
const turns = new WeakMap<App, Map<string, Turn>>();
const warn = (e: unknown) => console.warn("[omem] 检索使用记录失败：", (e as Error).message);

export const UNOPENED_PAGE_DAYS = 30;
export const UNOPENED_PAGE_MIN_SHOWS = 10;
// A full pass over a month of the log, on the main thread: a few times a day. In between the counts follow each search, open and citation below.
const PAGE_COUNTS_TTL = 6 * 3600_000;
// null means an open or citation in the window, regardless of how often the page appears later.
type PageCounts = Map<string, number | null>;
const pageCounts = new WeakMap<App, { at: number; counts: PageCounts }>();

function countPages(counts: PageCounts, refs: Iterable<string>, used: boolean) {
  for (const ref of refs) {
    if (!ref.startsWith("page:")) continue;
    const id = ref.slice(5);
    const n = counts.get(id);
    counts.set(id, used || n === null ? null : (n ?? 0) + 1);
  }
}

/** One pass over the indexed time range per PAGE_COUNTS_TTL; the writes below keep it current in between. */
async function recentPageCounts(app: App, at: number) {
  const cached = pageCounts.get(app);
  if (cached && at >= cached.at && at - cached.at < PAGE_COUNTS_TTL) return cached.counts;
  const counts: PageCounts = new Map();
  for await (const row of iterate<{ results: string; opened: string; cited: string }>(app.db,
    "select results, opened, cited from search_log where purpose = 'answer' and at >= ? and at <= ? and results like '%\"ref\":\"page:%'",
    new Date(at - UNOPENED_PAGE_DAYS * 86400_000).toISOString(), new Date(at).toISOString())) {
    const results: SearchResult[] = JSON.parse(row.results);
    countPages(counts, new Set(results.map(h => h.ref)), false);
    countPages(counts, JSON.parse(row.opened), true);
    countPages(counts, JSON.parse(row.cited), true);
  }
  pageCounts.set(app, { at, counts });
  return counts;
}

/** Current knowledge pages only. For ranking, look up just this answer's candidates and spare exact matches. */
export async function unopenedWikiPages(app: App, at = Date.now(), search?: { hits: Hit[]; query: string }): Promise<ReadonlyMap<string, number>> {
  const pages = new Map<string, number>();
  const query = search?.query.trim();
  let candidates: string[] | undefined;
  if (search) {
    const runId = searchRun.getStore();
    if (!runId || !turns.get(app)?.get(runId)?.answers) return pages;
    candidates = search.hits.filter(h => h.type === "page" && h.title !== query && h.path !== query && h.id !== query).map(h => h.id);
    if (!candidates.length) return pages;
  }
  const counts = await recentPageCounts(app, at);
  const ids = (candidates ?? [...counts.keys()]).filter(id => (counts.get(id) ?? 0) >= UNOPENED_PAGE_MIN_SHOWS);
  if (!ids.length) return pages;
  for (const id of await wikiKnowledgePageIds(app, ids, query)) pages.set(id, counts.get(id)!);
  return pages;
}

/** The search going on is for a run nobody waits for (writing a page, reading in), as somebody does for an answer, a rule's run and a flow's stage. */
export function searchAside(app: App): boolean {
  const runId = searchRun.getStore();
  return !!runId && !turns.get(app)?.has(runId);
}

type SearchObserver = { search(query: string): void; open(refs: string[]): unknown; cite(refs: string[]): unknown };
const observers = new WeakMap<App, Map<string, SearchObserver>>();
/** Only paired turns subscribe; disabled pairing adds no queries or retained records. */
export function observeSearchRun(app: App, runId: string, observer: SearchObserver) {
  let map = observers.get(app);
  if (!map) observers.set(app, map = new Map());
  map.set(runId, observer);
  return () => map.delete(runId);
}

export { isSearchAnswer };

export async function beginSearchLog(app: App, ctx: { id: string; kind: string; input: Record<string, unknown>; userId: string; spaceId: string | null }) {
  const answers = isSearchAnswer(ctx.kind, ctx.input);
  if (!answers && !setOff(ctx.kind, ctx.input).origin) return;
  let map = turns.get(app);
  if (!map) turns.set(app, map = new Map());
  try {
    const spaces = (await one<{ n: number }>(app.db, "select count(*) n from spaces where kind != 'worktree'"))!.n;
    const conversationId = await conversationOfRun(app, ctx.id);
    map.set(ctx.id, { userId: ctx.userId, spaceId: ctx.spaceId, spaces, recent: [], cited: new Set(), opened: new Set(), answers, uses: ctx.kind === "guest" ? null : { conversationId, texts: new Set(), opened: new Set() } });
  } catch (e) { warn(e); }
}

/** What was asked or reported, as its leads were looked up (opening/opening.ts): kept for later ones from the same place, and wherever the turn went straight to a lead and searched for nothing. */
export function noteTurnWords(app: App, runId: string, about: SetOff) {
  const uses = turns.get(app)?.get(runId)?.uses;
  if (uses) uses.about = { problem: about.problem, origin: about.origin };
}

export function searchResultRef(hit: Hit) {
  if (hit.type === "page") return `page:${hit.spaceId}/${hit.path}`;
  if (hit.type === "memory") return `mem:${hit.id}`;
  if (hit.sourceId) return `src:${hit.sourceId}`;
  return `${hit.type}:${hit.id}`;
}

/** What a search or a turn's opening chose from (candidates.ts), for the turns whose use is kept. */
export async function recordCandidates(app: App, kind: CandidateKind, shown: number, list: readonly Candidate[], runId: string | null | undefined = searchRun.getStore()) {
  if (!runId || !list.length || !turns.get(app)?.get(runId)?.uses) return;
  try { await keepCandidates(app, runId, kind, shown, list); } catch (e) { warn(e); }
}

/** Called after retrieval: never reads the database or changes a result. */
export async function recordSearch(app: App, query: string, spaces: string[] | undefined, hits: Hit[],
  objects?: import("./objects/lookup.ts").ObjectResults) {
  const runId = searchRun.getStore();
  if (runId) observers.get(app)?.get(runId)?.search(query);
  const turn = runId ? turns.get(app)?.get(runId) : undefined;
  if (!runId || !turn?.answers) return;
  try {
    const id = randomUUID();
    const results: SearchResult[] = hits.slice(0, 10).map((h, i) => ({ kind: h.type, ref: searchResultRef(h), space: h.spaceId, rank: i + 1, score: h.score, via: h.via, ...(h.lineStart ? { lineStart: h.lineStart, lineEnd: h.lineEnd ?? h.lineStart } : {}) }));
    if (objects) {
      // Track independently ranked lists without storing titles, snippets, hints or continuations.
      for (const [list, matches] of [["entry", objects.entries], ["related", objects.related]] as const)
        for (const [i, m] of matches.entries()) {
          const page = m.type === "page" || m.type === "case";
          results.push({ list, kind: page ? "page" : "chunk", ref: (page ? "page:" : "src:") + m.id,
            space: m.space, revision: m.revision, rank: i + 1, score: 0, via: [m.matched], lineStart: m.from, lineEnd: m.to });
        }
    }
    await run(app.db, `insert into search_log(id, at, run_id, user_id, purpose, query, query_hash, spaces, results, top_score)
      values(?,?,?,?, 'answer',?,?,?,?,?)`, id, now(), runId, turn.userId, query.slice(0, 500), createHash("sha256").update(query).digest("hex"), spaces?.length ?? turn.spaces, JSON.stringify(results), hits[0]?.score ?? null);
    const refs = new Set(results.map(h => h.ref));
    const cached = pageCounts.get(app);
    if (cached) countPages(cached.counts, refs, false);
    if (turn.uses && turn.uses.texts.size < USE_TEXTS) turn.uses.texts.add(query.slice(0, 500));
    turn.recent.push({ id, refs, opened: new Set(), other: new Set() });
    if (turn.recent.length > 30) turn.recent.shift();
  } catch (e) { warn(e); }
}

/** A page can open evidence returned as chunks: related contains its already loaded source refs. */
export async function recordSearchOpen(app: App, runId: string | null, ref: string, related: string[] = []) {
  if (runId) await observers.get(app)?.get(runId)?.open([ref, ...related]);
  const turn = runId ? turns.get(app)?.get(runId) : undefined;
  turn?.opened.add(ref);
  if (ref.startsWith("src:")) turn?.uses?.opened.add(ref.slice(4));
  if (!turn?.recent.length) return;
  try {
    const refs = [ref, ...related];
    const matches = new Map<Entry, string[]>();
    for (const r of new Set(refs)) {
      const entry = turn.recent.findLast(e => e.refs.has(r));
      if (entry) { const found = matches.get(entry) ?? []; found.push(r); matches.set(entry, found); }
    }
    for (const [entry, matched] of matches) {
      if (matched.every(r => entry.opened.has(r))) continue;
      const opened = new Set([...entry.opened, ...matched]);
      await run(app.db, "update search_log set opened = ? where id = ?", JSON.stringify([...opened]), entry.id);
      const cached = pageCounts.get(app);
      if (cached) countPages(cached.counts, matched, true);
      entry.opened = opened;
    }
    if (!matches.size) {
      const latest = turn.recent.at(-1)!;
      if (latest.other.has(ref)) return;
      await run(app.db, "update search_log set opened_other = opened_other + 1 where id = ?", latest.id);
      latest.other.add(ref);
    }
  } catch (e) { warn(e); }
}

/** Shares the assistant-message citation extraction, also used for a run's final output. */
export async function recordSearchCites(app: App, runId: string | null | undefined, text: string, spaceId?: string | null) {
  const turn = runId ? turns.get(app)?.get(runId) : undefined;
  const observer = runId ? observers.get(app)?.get(runId) : undefined;
  if (!turn && !observer) return;
  try {
    const cited = new Set<string>();
    for (const m of text.matchAll(/\b(src|mem):([A-Za-z0-9_-]+)/g)) cited.add(`${m[1]}:${m[2]}`);
    if (text.includes("omem:")) {
      const { citedAddresses } = await import("../shared/addresses/source.ts");
      for (const id of await citedAddresses(app, text)) cited.add("src:" + id);
    }
    for (const link of extractLinks(text)) {
      const target = link.includes(":") ? link.replace(":", "/") : `${spaceId ?? turn?.spaceId}/${link}`;
      cited.add(`page:${target}`);
    }
    for (const ref of cited) turn?.cited.add(ref);
    await observer?.cite([...cited]);
  } catch (e) { warn(e); }
}

/** Isolated measurements only need the in-memory turn. Do not run the settlement or write usage. */
export function discardSearchLog(app: App, runId: string) {
  turns.get(app)?.delete(runId);
}

export async function finishSearchLog(app: App, runId: string) {
  const turn = turns.get(app)?.get(runId);
  if (!turn) return;
  try {
    const output = (await one<{ output: string }>(app.db, "select output from runs where id = ?", runId))?.output;
    // Parse JSON so the answer's newlines and quoted links are real text, rather than JSON escapes.
    const strings = (v: unknown): string[] => typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
    if (output) for (const text of strings(JSON.parse(output))) await recordSearchCites(app, runId, text);
    const { uses } = turn, sources = [...turn.cited].flatMap(ref => ref.startsWith("src:") ? [ref.slice(4)] : []);
    if (uses) {
      const { problem = "", origin = null } = uses.about ?? {};
      await recordUses(app, { runId, userId: turn.userId, conversationId: uses.conversationId, origin, texts: [...(origin || !uses.texts.size ? [problem] : []), ...uses.texts], cited: sources, opened: [...uses.opened] });
      await settleCandidates(app, runId, turn.cited, turn.opened);
    }
    // Only citations of returned results count. Use the same intersection for storage and the cache.
    if (!turn.cited.size) return;
    const cited = new Set<string>();
    await tx(app.db, async () => {
      for (const row of await all<{ id: string; results: string }>(app.db, "select id, results from search_log where run_id = ?", runId)) {
        const results: SearchResult[] = JSON.parse(row.results);
        const matched = new Set(results.map(h => h.ref).filter(ref => turn.cited.has(ref)));
        if (!matched.size) continue;
        await run(app.db, "update search_log set cited = ? where id = ?", JSON.stringify([...matched]), row.id);
        for (const ref of matched) cited.add(ref);
      }
    });
    const cached = pageCounts.get(app);
    if (cached) countPages(cached.counts, cited, true);
  } catch (e) { warn(e); }
  finally { turns.get(app)?.delete(runId); }
}

/** One indexed batch per hourly cleanup, put into the archive first (search-archive.ts); leaves time for other work between batches. */
export async function pruneSearchLog(app: App, at = Date.now()) {
  const rows = await all<{ id: string; at: string }>(app.db, "select * from search_log where at < ? order by at limit 2000", runDataSince(at));
  archiveSearches(app, rows);
  await tx(app.db, async () => { for (const r of rows) await run(app.db, "delete from search_log where id = ?", r.id); });
  return rows.length;
}
