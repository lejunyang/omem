import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, dbTurn } from "../../core/db.ts";
import { queryTerms } from "./tokenize.ts";
import { type Found, type OpenContext, type OpenHit, type RowPart, type SearchKind, searchKinds, writtenKinds } from "./rows/kinds.ts";
import { nearRows } from "./rows/near.ts";
import { anyRows } from "./rows/store.ts";
import { placesAmong, ROWS_PER_ITEM, wordItems } from "./rows/words.ts";
import { foundByRows } from "./rows/materials.ts";
import { isCalled, namedRows, type NamedRow, namePlaces, wholeName } from "./rows/names.ts";
import { useMatches } from "./uses/uses.ts";
import { embedQuery, embeddingSpaces, vectorSearch } from "./vectors/embeddings.ts";
import { type PlanPatch, type Route, ROUTES, routeWeights } from "./plan/plan.ts";
import { rowNames, type Scope, type ScopeInput, searchScope } from "./plan/scope.ts";
import { snippet } from "./snippet.ts";
import { retrieve, pluginHitFilter, type SharedSearchAccess, type Retrieved } from "./providers.ts";
import { rerankScores } from "./rerank.ts";
import { countNoteHits, LEVEL_WEIGHT, noteFactor, notesOf, notesOn, noteText, type Level, type SourceNote } from "../sources/intake/attention.ts";
import { levelSql } from "../sources/intake/level-sql.ts";
import { citeBoost, citeCounts } from "../sources/links/cites.ts";
import { inlinePrefix } from "../sources/links/inline.ts";
import { catalog, sourcesUnder } from "../sources/catalog.ts";
import { queryText } from "./text-query.ts";
import { searchRows } from "./read-process.ts";
import { recordSelection, searchStage, traceSearch, type TraceOptions } from "./trace.ts";
import { withoutPrivate } from "../../kernel/identity/visibility/private.ts";
import { spacesWithCapabilityFor, visibleHitsFor } from "../../kernel/identity/visibility/readers.ts";
import { findingMatches } from "../sources/rows/findings.ts";
import { refsVisible } from "../sources/findings.ts";
import { entryResolver } from "../sources/shared/access.ts";
import { type Candidate } from "./candidates.ts";
import { recordCandidates, searchAside, searchResultRef, unopenedWikiPages } from "./search-log.ts";
import { entryScope, projectEntryHits } from "./entry-hits.ts";
import { andNot, PASSAGE, type SkipRule, sourceColumns } from "./context-off.ts";
import { closedClassOf } from "../../kernel/modules/context-classes.ts";

export type HitType = "chunk" | "page" | "memory" | "symbol" | "requirement" | "item" | "profile";
export type Hit = {
  type: HitType;
  /** chunk: chunk id; page: space/slug; memory: memory id; symbol: source id#qname; requirement: node id; item: item id; profile: space/tag */
  id: string;
  spaceId: string;
  title: string;
  /** heading path, symbol qname or page slug */
  path: string;
  sourceId?: string;
  uri?: string;
  sourceKind?: string;
  lineStart?: number;
  lineEnd?: number;
  snippet: string;
  score: number;
  via: string[];
  status?: string;
  /** The source's level when it is not normal (focus / reference). */
  attention?: string;
  /** Notes on the hit's lines: outdated, wrong, key (sources/attention.ts). */
  notes?: string[];
  /** Ids of those notes (counted for the review list, not returned). */
  noteIds?: number[];
  /** Other sources with exactly the same text, folded into this hit (“另有 N 份相同内容”). */
  sameAs?: { sourceId: string; uri: string; title: string; spaceId: string }[];
  /** Other copies of the same thing on its platform (origin_key: someone else's copy of a chat, a document in another space), not shown separately. */
  elsewhere?: { sourceId: string; title: string; spaceId: string }[];
  /** The source's text hash (for folding identical documents; not returned). */
  hash?: string;
  /** Its place in each lane that found it (for the record of what a search chose from, candidates.ts; not returned). */
  places?: Record<string, number>;
  /** What was noted of these lines when they were read (sources/rows/findings.ts), the first line of `snippet`. For the reranker; not returned: whoever hides the snippet hides this. */
  said?: string;
  /** Replay (agents/replay-view.ts): the document or page changed after the question's time. */
  later?: boolean;
  /** The reranker's relevance when it reordered this hit (search/rerank.ts). */
  rerank?: number;
  /** The retrieval question that contributed this hit. */
  matchedAsk?: string;
  /** The heading of the part of a page its snippet is from ("" before the first). */
  section?: string;
  /** Filed in the outline section this was asked in. */
  filed?: true;
  /** A share entry's hit whose Feishu access is not known yet: title and hint only, no text (entry-hits.ts). */
  access?: "check";
  /** What kind of thing it is, for one found by its rows (rows/kinds.ts): a page that is a case says so. */
  kind?: string;
  /** When it was said or last changed. */
  at?: string;
  /** When a material was first taken in. */
  added?: string;
};

export type SearchOptions = PlanPatch & ScopeInput & {
  userId: string;
  /** Asked in this Wiki outline section (wiki/outline): what is filed there goes first, and comes back marked (`filed`). Its space need not be `home`. */
  section?: { space: string; id: string };
  /** A delegated tool call must satisfy both readers before deduplication, reranking and truncation. */
  readers?: readonly string[];
  /** Additional sharing rules for sending candidates to a plugin (federation). */
  shared?: SharedSearchAccess;
  /** Origins of the query material, independent of the spaces searched. Null means an unknown origin. */
  sourceSpaces?: readonly string[] | null;
  spaces?: string[];
  limit?: number;
  /** Max hits from one source (keeps result lists diverse). 0 = unlimited. */
  perSource?: number;
  includeHistory?: boolean;
  /** Also return sources marked “ignore” (looking for one on purpose). */
  includeIgnored?: boolean;
  /** false: do not retain query diagnostics or attach them to a run (browser context). */
  record?: boolean;
  /** Correlate concurrent branches with the tool call that started them. */
  observe?: TraceOptions["observe"];
  /** Evaluation only. Require a known, different conversation of this reader before this timestamp. */
  experienceBefore?: string;
  /** Evaluation only. What counts as recent is counted back from here. */
  now?: string;
  /**
   * Asked once more of what is left when copies are merged, before it takes its places among the rest: those it
   * returns stay, as it returns them (a question answered again sees what was there then).
   */
  admit?: (hits: Hit[]) => Hit[] | Promise<Hit[]>;
  /** Told what the answer was cut from, in its order, for a caller that keeps a record of its own (`record: false`). */
  chosenFrom?: (list: Candidate[]) => void;
  /** false: the notes that shaped the result are not counted for the review list (a measurement is not someone looking). */
  countNotes?: boolean;
  /** The conversation this is asked in: what its own turns used is not looked up again (uses/uses.ts). */
  conversationId?: string | null;
  /** Of what was used before (uses/uses.ts), only what came from this place, asked this near at least; found with the vector route off too. */
  usesFrom?: { origin: string; near: number };
  /** Only sources below this catalog node of a space (sources/catalog.ts); pages and memories are left out. */
  under?: { space: string; node: string };
  /** Only these sources (pages and memories left out), like `under`: what a member reads of their groups (auth/chat-readers.ts). */
  sourceIds?: string[];
  /**
   * Sources the reader may see (auth/visibility.ts `hitFilter`): the others are left out before copies
   * of one chat or document are merged, so the copy they can read is the one shown.
   */
  visible?: (sourceId: string) => boolean | Promise<boolean>;
  /**
   * Branch or delegation indexes (spaces of kind worktree) this search may use besides those named
   * in `spaces`: a run's own delegation (worktree-index.ts runOverlaySpaces). They join only next to
   * their repository. Every other overlay stays out unless named: without `spaces` a search sees
   * the repositories' baselines only, not every branch anyone indexed (docs/v2/context/code-index.md).
   */
  overlays?: string[];
  /** Of these kinds (by name, plan/scope.ts) only what is in these spaces: where a run may look for items, what a guest is told of people. */
  reach?: Readonly<Record<string, readonly string[]>>;
  /**
   * Also search the originals this person (`userId`) may read through a share entry targeted inside
   * `spaces` (sources/shared/search.ts), shown as the entry: `sourceId` the entry id, `spaceId` its
   * target, the original's lines (entry-hits.ts). Never with `shared`. Off by default; set by the entry
   * points that show entries, never from a request.
   */
  entries?: boolean;
};

const RRF_K = 60;
const UNOPENED_PAGE_WEIGHT = 0.7;
/** What is filed in the section asked in counts this much: the last of a route comes about where the first of what is filed elsewhere does. */
const FILED = 2;
/**
 * A question that is nothing but a name or a title asks for what is called that: found by its words or its name, it
 * counts this much. With one share, what two routes only brush stands above it. Not when more than `SEVERAL` are called
 * that: `index` names nothing, and would fill the page.
 */
const NAMED = 2, SEVERAL = 5;
/** Passages taken in by what was noted when they were read, for a search of the usual length. */
const FINDINGS = 24;
/** What a question is compared with by meaning: what an item says, and the questions it answers. */
const MEANT = [{ route: "vector", parts: ["title", "body"] }, { route: "asks", parts: ["ask"] }] satisfies { route: Route; parts: RowPart[] }[];

function spaceFilter(column: string, spaces?: string[], exclude: string[] = []) {
  if (!spaces?.length) return exclude.length ? { sql: ` and ${column} not in (${exclude.map(() => "?").join(",")})`, params: exclude } : { sql: "", params: [] as string[] };
  return { sql: ` and ${column} in (${spaces.map(() => "?").join(",")})`, params: spaces };
}

/** Overlay spaces (branch and delegation indexes) with the repository each is over. */
export async function overlaySpaces(app: App): Promise<Map<string, string>> {
  return new Map((await all<{ id: string; repo: string | null }>(app.db, "select id, json_extract(settings, '$.repo') repo from spaces where kind = 'worktree'")).map((r) => [r.id, r.repo ?? ""]));
}

/**
 * The spaces a search covers once overlays are settled: named spaces plus the allowed overlays over
 * a named repository; with no spaces named, everything except the overlays not allowed (`exclude`).
 */
export async function withOverlays(app: App, spaces: string[] | undefined, allowed: string[] = []): Promise<{ spaces?: string[]; exclude: string[]; overlays: string[] }> {
  const all_ = await overlaySpaces(app);
  if (spaces?.length) {
    const extra = allowed.filter((id) => all_.has(id) && spaces.includes(all_.get(id)!) && !spaces.includes(id));
    return { spaces: extra.length ? [...spaces, ...extra] : spaces, exclude: [], overlays: extra };
  }
  const ok = new Set(allowed);
  return { spaces: undefined, exclude: [...all_.keys()].filter((id) => !ok.has(id)), overlays: allowed.filter((id) => all_.has(id)) };
}

/**
 * Repository files a branch or delegation index stands in for, by repository space: when both are
 * searched, the index has the file as it is on the branch (or says it was deleted there), so the
 * repository's copy is left out. Only for indexes named in `spaces` (searching everything mixes
 * every branch and must not hide the checked-out code).
 */
export async function shadowedFiles(app: App, spaces?: string[], overlays: string[] = []): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  // Searching everything: only overlays allowed explicitly (a run's own delegation) stand in for their repository.
  const ids = spaces?.length ? spaces : overlays;
  if (!ids.length) return out;
  const rows = await all<{ id: string; settings: string }>(app.db, `select id, settings from spaces where kind = 'worktree' and id in (${ids.map(() => "?").join(",")})`, ...ids);
  for (const r of rows) {
    const st = JSON.parse(r.settings || "{}") as { repo?: string; deleted?: string[] };
    if (!st.repo || (spaces?.length && !spaces.includes(st.repo))) continue;
    const set = out.get(st.repo) ?? new Set<string>();
    for (const f of await all<{ uri: string }>(app.db, "select uri from sources where space_id = ? and deleted_at is null", r.id)) set.add(f.uri);
    for (const f of st.deleted ?? []) set.add(f);
    out.set(st.repo, set);
  }
  return out;
}

/**
 * How much the owner cares about the source (focus up, reference down), what is marked on the hit's
 * lines and how often the source was cited. A note acts in proportion to the part of the hit it covers,
 * an agent's at half strength until the owner confirms it (`noteFactor`); passages the owner marks (or
 * confirms) wrong or not to search are left out. The notes travel with the hit, with the first lines of
 * the correction they point at, so the reader sees “this part is outdated, read X instead” next to the
 * snippet. Citations give at most ×1.1 (sources/cites.ts).
 */
async function weigh(app: App, hits: Hit[], spaces?: string[], readers?: readonly string[]): Promise<Hit[]> {
  const ids = hits.flatMap((h) => (h.sourceId && h.type !== "symbol" ? [h.sourceId] : []));
  const notes = await notesOf(app, ids);
  const cites = await citeCounts(app, hits.flatMap((h) => (h.sourceId ? [h.sourceId] : [])));
  const kept: Hit[] = [];
  for (const h of hits) {
    if (h.attention) h.score *= LEVEL_WEIGHT[h.attention as Level] ?? 1;
    const cited = h.sourceId ? cites.get(h.sourceId) : 0;
    if (cited) h.score *= citeBoost(cited);
    const on = notesOn(notes.get(h.sourceId ?? ""), h.lineStart, h.lineEnd).filter((n) => n.kind !== "note" || n.lineStart !== null);
    if (!on.length) {
      kept.push(h);
      continue;
    }
    let drop = false;
    for (const n of on) {
      const f = noteFactor(n, h.lineStart, h.lineEnd);
      if (f.drop) drop = true;
      h.score *= f.factor;
    }
    if (drop) continue;
    h.notes = [...h.notes ?? [], ...await seqMap(on, async (n) => {
      if (readers && n.ref?.includes("src:") && !await refsVisible(app, readers, [n.ref], spaces)) return noteText({ ...n, ref: null });
      return noteText(n) + await correction(app, n, spaces, (readers?.length ?? 0) > 1);
    })];
    h.noteIds = on.map((n) => n.id);
    kept.push(h);
  }
  return kept;
}

/** The first lines a wrong or outdated note points at (readable spaces only), so the reader need not look them up. */
async function correction(app: App, n: SourceNote, spaces: string[] | undefined, keepWholeRefs: boolean) {
  if ((n.kind !== "wrong" && n.kind !== "outdated") || !n.ref) return "";
  const m = /src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?/.exec(n.ref);
  if (!m) return "";
  const s = await one<{ space_id: string; text: string; deleted_at: string | null; kind: string; uri: string }>(app.db, "select space_id, text, deleted_at, kind, uri from sources where id = ?", m[1]);
  // Nor from a subclass that is off (search/context-off.ts).
  if (!s || s.deleted_at || (spaces?.length && !spaces.includes(s.space_id)) || closedClassOf("sources", s)) return "";
  const from = m[2] ? Number(m[2]) : 1;
  const text = s.text.split("\n").slice(from - 1, m[3] ? Number(m[3]) : from + 4).join(" ").replace(/\s+/g, " ").trim();
  return text ? ` 更正原文：“${inlinePrefix(text, 200, keepWholeRefs)}${text.length > 200 ? "…" : ""}”` : "";
}

/** Marks those filed in this outline section. */
async function markFiled(app: App, hits: readonly Ranked["hit"][], { space, id }: NonNullable<SearchOptions["section"]>) {
  const own = hits.filter((h) => h.kind), list = (values: string[]) => JSON.stringify([...new Set(values)]), inList = "in (select value from json_each(?))";
  const filed = new Set((await searchRows<{ item: string }>(app, "section", `select distinct item from search_rows where kind ${inList} and item ${inList} and space_id = ? and section = ?`,
    list(own.map((h) => h.kind!)), list(own.map((h) => h.id)), space, id)).map((r) => r.item));
  for (const h of own) if (filed.has(h.id)) h.filed = true;
}

/** `named`: the question is nothing but its name. */
type Ranked = { key: string; hit: Omit<Hit, "score" | "via">; rank: number; via: string; named?: boolean };
/** `once`: routes that ask the same of a thing. Found by several of them it counts once, where it did best. */
type Lane = { weight: number; items: readonly Ranked[]; once?: string };
/** `thing`: what counts as one of that name. */
function named(items: readonly Ranked[], called: (item: Ranked) => boolean, thing = (item: Ranked) => item.key): Ranked[] {
  const own = new Set(items.filter(called)), few = new Set([...own].map(thing)).size <= SEVERAL;
  return items.map((i) => (few && own.has(i) ? { ...i, named: true } : i));
}

/** Reciprocal rank fusion: robust, parameter-light, explains itself ("via"). */
function fuse(lanes: readonly Lane[]): Hit[] {
  const fused = new Map<string, Hit>(), best = new Map<string, number>();
  for (const { weight, items, once } of lanes)
    for (const item of items) {
      const prev = fused.get(item.key), at = `${once} ${item.key}`, had = (once && best.get(at)) || 0;
      const add = Math.max(0, (item.named ? NAMED : 1) * weight / (RRF_K + item.rank + 1) - had);
      if (once) best.set(at, had + add);
      if (prev) {
        prev.score += add;
        prev.places![item.via] ??= item.rank;
        if (item.hit.matchedAsk) prev.matchedAsk = item.hit.matchedAsk;
        if (item.hit.section !== undefined) Object.assign(prev, { snippet: item.hit.snippet, section: item.hit.section });
        if (item.hit.said) Object.assign(prev, { snippet: item.hit.snippet, said: item.hit.said });
        if (!prev.via.includes(item.via)) prev.via.push(item.via);
      } else fused.set(item.key, { ...item.hit, score: add, via: [item.via], places: { [item.via]: item.rank } });
    }
  return [...fused.values()];
}

/** For a search that ranks things whole (plan/plan.ts): each sort of thing as each way of looking found it, counting for what that way does. */
function apart(lists: readonly { route: Route; items: readonly Ranked[] }[], share: (by: Route) => number): { weight: number; lanes: Lane[] }[] {
  const out = new Map<string, { weight: number; lanes: Lane[] }>();
  const sortOf = ({ hit }: Ranked) => (hit.type === "symbol" ? "chunk" : hit.type);
  for (const by of Object.keys(ROUTES) as Route[])
    for (const { items } of lists.filter((l) => l.route === by))
      for (const sort of new Set(items.map(sortOf))) {
        // What a page says and the questions it answers are both its meaning.
        const key = `${by === "asks" ? "vector" : by} ${sort}`, had = out.get(key), lane = { weight: share(by), items: items.filter((i) => sortOf(i) === sort) };
        if (had) { had.weight = Math.max(had.weight, lane.weight); had.lanes.push(lane); } else out.set(key, { weight: lane.weight, lanes: [lane] });
      }
  return [...out.values()];
}

type ChunkRow = { id: number; space_id: string; title: string; path: string; source_id: string; uri: string; kind: string; line_start: number; line_end: number; text: string; stitle: string; attention: string | null; hash: string; at: string; added: string };
function chunkHit(r: ChunkRow, query: string, keepWholeRefs: boolean): Ranked["hit"] {
  return {
    type: "chunk",
    id: String(r.id),
    spaceId: r.space_id,
    title: r.stitle,
    path: r.path || r.title,
    sourceId: r.source_id,
    uri: r.uri,
    sourceKind: r.kind,
    lineStart: r.line_start,
    lineEnd: r.line_end,
    // Several readers: each reference in it is checked for them, and one that lost its front would not be seen.
    snippet: snippet(r.text, query, 360, keepWholeRefs, !keepWholeRefs),
    ...(r.attention ? { attention: r.attention } : {}),
    hash: r.hash,
    at: r.at,
    added: r.added,
  };
}
/** Bounded primary-key reads. Source ids reuse a ranked chunk when possible, then the source/ord index. */
async function hydrateRoute(app: App, opts: SearchOptions, route: Retrieved, best: Map<string, string>, scope: Pick<Scope, "rows">, reading: OpenContext) {
  const refs = route.refs.filter(r => route.kinds.includes(r.type === "source" ? "chunk" : r.type));
  const ids = (type: string) => refs.filter(r => r.type === type).map(r => r.id);
  const chunks = new Map(ids("source").flatMap(id => best.has(id) ? [[id, best.get(id)!] as const] : []));
  const missing = ids("source").filter(id => !chunks.has(id));
  if (missing.length) {
    const first = await searchRows<{ source: string; id: number | null }>(app, "plugin.sources",
      `select j.value source, (select c.id from chunks c where c.source_id=j.value order by ord limit 1) id from json_each(?) j`, JSON.stringify(missing));
    for (const r of first) if (r.id !== null) chunks.set(r.source, String(r.id));
  }
  const byKey = new Map<string, Ranked["hit"]>();
  const add = (hit: Ranked["hit"]) => {
    if (route.spaces.includes(hit.spaceId)) byKey.set(hit.type + ":" + hit.id, hit);
  };
  for (const hit of (await reading.passages([...ids("chunk"), ...ids("source").flatMap(id => chunks.get(id) ?? [])].map(Number).filter(Number.isInteger))).values()) add(hit);
  for (const def of searchKinds()) {
    const wanted = def.type === "chunk" ? [] : ids(def.type);
    if (wanted.length && scope.rows(def).length) for (const h of (await def.open(app, new Map(wanted.map(id => [id, undefined])), reading)).values()) add({ ...h, kind: def.kind });
  }
  const ranked: Ranked[] = [];
  const readable = await pluginHitFilter(app, byKey.values(), opts.userId, opts.shared);
  for (const ref of refs) {
    const key = ref.type === "source" ? "chunk:" + chunks.get(ref.id) : ref.type + ":" + ref.id;
    const hit = byKey.get(key);
    if (hit && readable(hit)) ranked.push({ key, hit, rank: ranked.length, via: route.via });
    byKey.delete(key);
  }
  return ranked;
}

export async function search(app: App, query: string, opts: SearchOptions): Promise<Hit[]> {
  if (opts.record === false) return searchInner(app, query, opts);
  let from: Candidate[] = [];
  const hits = await traceSearch(app, query, opts.spaces, () => searchInner(app, query, { ...opts, chosenFrom: (list) => { from = list; } }), { observe: opts.observe });
  await recordCandidates(app, "search", hits.length, from);
  return hits;
}

async function searchInner(app: App, query: string, input: SearchOptions): Promise<Hit[]> {
  if (input.spaces?.length === 0) return [];
  const ov = await withOverlays(app, input.spaces, input.overlays);
  const opts: SearchOptions = { ...input, spaces: ov.spaces };
  const keepWholeRefs = (opts.readers?.length ?? 0) > 1;
  const excluded = new Set(ov.exclude);
  // Share entries: the originals they open, worked out here for this person, never taken from the caller.
  // Pick the first shared entry only among readable targets. Otherwise an inaccessible
  // first target would mask another entry for the very same original.
  const targets = opts.entries && opts.readers ? await spacesWithCapabilityFor(app, opts.readers, "sources.view") : null;
  const entry = await entryScope(app, opts, targets ? targets.filter(id => !opts.spaces || opts.spaces.includes(id)) : opts.spaces);
  const limit = opts.limit ?? 20;
  // Of each thing looked for, by each way of looking, when they are ranked whole.
  const each = opts.whole ?? limit;
  const pool = Math.max(60, each * 4);
  // What is off, not asked for or too old is left out of every route below before candidates are read.
  const scope = searchScope(opts, opts.now ? Date.parse(opts.now) : undefined);
  const lists: { route: Route; items: Ranked[] }[] = [];
  /** The first passage found of each material. */
  const shown = new Map<string, OpenHit>();
  // Two things found may lead to the same passage: it counts once in a route, where it came first.
  const rank = (by: Route, items: Ranked[]) => {
    const first = new Map<string, Ranked>();
    for (const item of items) {
      const had = first.get(item.key);
      if (!had || item.rank < had.rank) first.set(item.key, item);
      if (item.hit.type === "chunk" && !shown.has(item.hit.sourceId!)) shown.set(item.hit.sourceId!, item.hit);
    }
    if (first.size) lists.push({ route: by, items: [...first.values()] });
  };
  const searchTerms = queryTerms(query), whole = wholeName(query), titled = (i: Ranked) => isCalled(i.hit.title, whole);
  const match = searchTerms.length > 0;

  const route = routeWeights(opts.routes);
  // A folder of the catalog: its sources only.
  const underIds = opts.under ? sourcesUnder(await catalog(app, opts.under.space), opts.under.node) : (opts.sourceIds ?? null);
  const defs = underIds ? [] : searchKinds().filter(d => scope.rows(d).length), kinds = defs.flatMap(scope.rows);
  const plugins = route.plugins && app.config.search.retrievers.length ? dbTurn(() => retrieve(app, query, opts, new Set([...(scope.by("plugins").materials ? ["chunk" as const] : []), ...defs.flatMap(d => d.type === "page" || d.type === "memory" ? [d.type] : [])]), excluded)) : null;
  const inUnder = underIds ? new Set(underIds) : null;
  const underParams = underIds ? [JSON.stringify(underIds)] : [];
  // Originals outside a source list would only be dropped after the queries: leave them out of the queries.
  const opened = entry ? [...entry.values()].filter(s => !inUnder || inUnder.has(s.originalId)) : undefined;
  /** Materials one of the routes finds whole by their rows: their passages would count a second time. An original opened by a share entry has its rows in a space not searched here. */
  const wholeBy = (by: Route): SkipRule[] => foundByRows(defs.flatMap(scope.by(by).rows)).map(rule => opened?.length ? { ...rule, keep: opened.map(s => s.originalId) } : rule);
  // Passages by their words take the longest: asked for while the rest is, one after the other, and put in front of it below.
  const byWords = match && scope.by("fts").materials && route.fts ? queryText(app, "fts", "chunk", { terms: searchTerms, spaces: opts.spaces, limit: pool, visibility: { excludeSpaces: ov.exclude, sourceIds: underIds ?? undefined, skip: [...scope.by("fts").skip, ...(route.text ? wholeBy("text") : [])], includeIgnored: opts.includeIgnored, ...(opened?.length ? { entrySources: opened.map(s => ({ originalId: s.originalId, entryId: s.entryId })) } : {}) } }).then((rows) =>
    rows.map(({ data: r }, i): Ranked => ({ key: `chunk:${r.id}`, rank: i, via: "全文", hit: chunkHit(r, query, keepWholeRefs) }))) : null;
  // What goes wrong there is thrown where it is awaited.
  byWords?.catch(() => {});

  // By meaning: passages, the rows, what questions put like this one came to rest on before (uses/uses.ts), and passages
  // by what was noted when they were read (sources/rows/findings.ts). Looked up in another process, so asked for all at
  // once, and put down below in the order they count in.
  const near = embeddingSpaces(app, opts.spaces ?? null), kept = !!embeddingSpaces(app, null);
  const meant = app.config.embeddings.provider !== "none" && (!near || near.length > 0) && !!(route.vector || route.asks || route.findings || opts.usesFrom || opts.experienceBefore);
  let made: Promise<Float32Array | null> | undefined;
  const vector = () => (made ??= dbTurn(() => embedQuery(app, query, "query", near, opts.sourceSpaces)).catch(() => null));
  /** A library with none of them keeps the lists and scores it had, and is spared the query's vector. */
  const ask = <T>(stage: string, any: () => boolean | Promise<boolean>, look: (q: Float32Array) => Promise<T[]>): Promise<T[]> => {
    const found = (async () => {
      const q = meant && await any() ? await vector() : null;
      return q ? searchStage(stage, () => look(q)).catch(() => []) : [];
    })();
    found.catch(() => {});
    return found;
  };
  // Kinds that lead are ranked together, each of the others by itself (rows/kinds.ts).
  const lead = defs.filter(d => d.lead), others = defs.filter(d => !d.lead), groups = [lead, ...others.map(d => [d])];
  const lanes = MEANT.filter(l => route[l.route]);
  const rowed = meant && lanes.length > 0 && defs.length > 0 && await anyRows(app, kinds, lanes.flatMap(l => l.parts));
  const byRow = ask("rows.near", () => rowed, (q) => nearRows(app, q, {
    lanes: lanes.flatMap((l) => groups.map((g) => ({ kinds: g.flatMap(scope.by(l.route).rows), parts: l.parts, limit: pool }))), spaces: near ?? undefined, skip: scope.rowSkip, history: opts.includeHistory }));
  // Asking for twice as many and dropping those found by their rows is one lookup for all; inside the scan it would be one for each.
  const without = rowed ? wholeBy("vector") : [], most = underIds ? pool * 5 : pool;
  const byPassage: Promise<{ chunkId: number }[]> = scope.by("vector").materials && route.vector
    ? vectorSearch(app, query, opts.spaces, without.length ? most * 2 : most, opts.sourceSpaces, opened, scope.by("vector").skip).catch(() => []) : Promise.resolve([]);
  const byUse = ask("uses.lookup", () => !!route.uses && app.config.search.uses && scope.by("uses").materials && !opts.shared && !kept && anyRows(app, ["uses"], ["used"]), (q) => useMatches(app, q, {
    limit: 24, spaces: opts.spaces, conversationId: opts.conversationId, from: opts.usesFrom,
    past: opts.experienceBefore ? { at: opts.experienceBefore, reader: opts.userId } : undefined }));
  const byNote = ask("findings.lookup", () => !!route.findings && scope.by("findings").materials && !opts.shared && anyRows(app, ["findings"], ["note"]), (q) => findingMatches(app, q, {
    limit: Math.max(FINDINGS, each), spaces: near ?? undefined, sourceIds: underIds ?? undefined, skip: scope.by("findings").skip }));

  if (scope.by("symbol").code && route.symbol) {
    const idents = [...new Set(query.match(/[A-Za-z_$][\w$]{2,}/g) ?? [])];
    if (idents.length) {
      const sf = spaceFilter("y.space_id", opts.spaces, ov.exclude), file = sourceColumns("s");
      const closed = andNot(scope.by("symbol").skip, file);
      const rows = await searchRows<{ source_id: string; space_id: string; name: string; qname: string; kind: string; line_start: number; line_end: number; signature: string; uri: string; at: string; added: string }>(
        app, "symbol",
        `select y.source_id, y.space_id, y.name, y.qname, y.kind, y.line_start, y.line_end, y.signature, s.uri, ${file.at} at, s.captured_at added
         from symbols y join sources s on s.id = y.source_id
         where lower(y.name) in (${idents.map(() => "?").join(",")}) ${sf.sql}${underIds ? " and y.source_id in (select value from json_each(?))" : ""} and s.deleted_at is null${closed.sql}
         order by y.exported desc, (y.line_end - y.line_start) desc limit 30`,
        ...idents.map((i) => i.toLowerCase()),
        ...sf.params,
        ...underParams,
        ...closed.params,
      );
      const dotted = (name: string) => `.${name.toLowerCase().replace(/#|::/g, ".")}`;
      const own = rows.filter((r) => dotted(r.qname).endsWith(dotted(whole)));
      rank("symbol", named(
        [...own, ...rows.filter((r) => !own.includes(r))].map((r, i) => ({
          key: `symbol:${r.source_id}#${r.qname}`,
          rank: i,
          via: "符号",
          hit: {
            type: "symbol",
            id: `${r.source_id}#${r.qname}`,
            spaceId: r.space_id,
            title: r.uri,
            path: r.qname,
            sourceId: r.source_id,
            uri: r.uri,
            sourceKind: "code",
            lineStart: r.line_start,
            lineEnd: r.line_end,
            snippet: `${r.kind} ${r.signature}`,
            at: r.at,
            added: r.added,
          },
        })), (i) => i.rank < own.length));
    }
  }

  /** Passages of materials read back, with what this search covers, or what one of its routes does. */
  const passages = async (ids: readonly number[], stage = "passages", { skip }: Pick<Scope, "skip"> = scope): Promise<Map<number, Ranked["hit"]>> => {
    if (!ids.length) return new Map();
    const closed = andNot(skip, PASSAGE);
    const rows = await searchRows<ChunkRow & { deleted_at: string | null }>(
      app, stage,
      `select c.id, c.space_id, c.title, c.path, c.source_id, s.uri, s.kind, s.title stitle, c.line_start, c.line_end, c.text, s.deleted_at, ${levelSql()} attention, s.hash, ${PASSAGE.at} at, s.captured_at added
         from chunks c join sources s on s.id = c.source_id where c.id in (${ids.map(() => "?").join(",")})${closed.sql}`,
      ...ids,
      ...closed.params,
    );
    return new Map(rows.filter((r) => !r.deleted_at && (!excluded.has(r.space_id) || !!entry?.has(r.source_id)) && (opts.includeIgnored || r.attention !== "ignore") && (!inUnder || inUnder.has(r.source_id)))
      .map((r) => [r.id, chunkHit(r, query, keepWholeRefs)]));
  };
  const rankedPassages = async (by: Route, ids: readonly number[], via: string, without: readonly SkipRule[] = []): Promise<Ranked[]> => {
    const hits = await passages(ids, `${by}.hydrate`, { skip: [...scope.by(by).skip, ...without] });
    return ids.filter((id) => hits.has(id)).map((id, rank) => ({ key: `chunk:${id}`, rank, via, hit: hits.get(id)! }));
  };

  // Pages, memories, requirement points and the like, by the rows they are found by (rows/): a ranking of each kind by
  // the words, one of all of them by meaning. An item counts once, by its best row. Kinds that do not lead take the
  // place they would have among those that do, without moving them.
  const reading: OpenContext = { query, keepWholeRefs, history: opts.includeHistory, readers: opts.readers ?? [opts.userId], passages, shown: id => shown.get(id), named: false };
  // By where it is now: a row may still say where it was.
  const inReach = (kind: string, h: OpenHit) => !excluded.has(h.spaceId) && (!opts.spaces || opts.spaces.includes(h.spaceId)) && rowNames(kind).every(name => opts.reach?.[name]?.includes(h.spaceId) ?? true);
  const readBack = async (def: SearchKind, found: readonly (Found & { kind: string; item: string; at: string })[]): Promise<Map<string, Pick<Ranked, "key" | "hit">>> => {
    const mine = new Set(writtenKinds(def)), asked = new Map(found.filter(h => mine.has(h.kind)).map(h => [h.item, h]));
    if (!asked.size) return new Map();
    const [own, ...bigger] = rowNames(def.kind), only = (name: string) => !!opts.only?.includes(name);
    return new Map([...await def.open(app, asked, { ...reading, named: only(own) && !bigger.some(only) })].filter(([item, h]) => inReach(asked.get(item)!.kind, h))
      .map(([item, h]) => [item, { key: `${h.type}:${h.id}`, hit: { ...(def.type === "chunk" ? {} : { kind: asked.get(item)!.kind }), at: asked.get(item)!.at, ...h } }]));
  };
  if (match && defs.length && route.text) {
    const byWord = async (some: readonly SearchKind[]) => some.length ? wordItems(app, await queryText(app, "rows", "row", { terms: searchTerms, spaces: opts.spaces, limit: pool * ROWS_PER_ITEM * some.length, visibility: { rowKinds: some.flatMap(scope.by("text").rows), skip: scope.rowSkip, history: opts.includeHistory } })) : [];
    const first = await byWord(lead), rest = await byWord(others);
    for (const def of defs) {
      const mine = new Set(writtenKinds(def)), top = (def.lead ? first : rest).filter(h => mine.has(h.kind)).slice(0, pool), hits = await readBack(def, top);
      const places = def.lead ? [...top.keys()] : placesAmong(first, top);
      rank("text", named(top.flatMap(({ item }, i) => hits.has(item) ? [{ ...hits.get(item)!, rank: places[i], via: def.label }] : []), titled));
    }
  }

  if (defs.length && route.names) {
    const called = namePlaces(await namedRows(app, query, { kinds: defs.flatMap(scope.by("names").rows), spaces: opts.spaces, exclude: ov.exclude, skip: scope.rowSkip, history: opts.includeHistory })).filter(h => h.rank < pool);
    const seen: (NamedRow & Pick<Ranked, "key" | "hit">)[] = [];
    for (const def of defs) { const hits = await readBack(def, called); seen.push(...called.flatMap(h => hits.has(h.item) ? [{ ...h, ...hits.get(h.item)! }] : [])); }
    // Placed again among those this reader gets: others of the same name do not hold them back.
    const placed = namePlaces(seen), exact = new Set(placed.filter((h) => h.text === whole).map((h) => h.key));
    rank("names", named(placed.map(({ key, hit, rank }) => ({ key, hit, rank, via: "按原名" })), (i) => exact.has(i.key)));
  }

  rank("vector", (await rankedPassages("vector", (await byPassage).map((v) => v.chunkId), "语义", without)).slice(0, most));
  const byMeaning = await byRow;
  for (const [i, lane] of byMeaning.length ? lanes.entries() : []) {
    const mine = byMeaning.slice(i * groups.length, (i + 1) * groups.length), list: Ranked[] = [];
    for (const [g, top] of mine.entries()) for (const def of groups[g]) {
      const hits = await readBack(def, top), own = writtenKinds(def), places = g ? placesAmong(mine[0], top) : [...top.keys()];
      for (const [n, h] of top.entries()) if (own.includes(h.kind) && hits.has(h.item)) list.push({ ...hits.get(h.item)!, rank: places[n], via: h.part === "ask" ? "问法语义" : def.meaning });
    }
    rank(lane.route, list);
  }
  rank("uses", await rankedPassages("uses", await byUse, "以往用过"));
  const noted = await byNote, said = new Map(noted.map((f) => [String(f.chunkId), f.said]));
  rank("findings", (await rankedPassages("findings", noted.map((f) => f.chunkId), "整理结果")).map((r) =>
    said.get(r.hit.id) ? { ...r, hit: { ...r.hit, said: said.get(r.hit.id), snippet: `${said.get(r.hit.id)}\n${r.hit.snippet}` } } : r));

  if (byWords) lists.unshift({ route: "fts", items: named(await byWords, titled, (i) => i.hit.sourceId!) });

  if (plugins) {
    const existing = lists.flatMap(l => l.items).filter(r => r.hit.type === "chunk").sort((a, b) => a.rank - b.rank);
    const best = new Map<string, string>();
    for (const { hit } of existing) if (!best.has(hit.sourceId!)) best.set(hit.sourceId!, hit.id);
    const own = scope.by("plugins");
    for (const found of await plugins) rank("plugins", await hydrateRoute(app, opts, found, best, own, { ...reading, passages: (ids) => passages(ids, undefined, own) }));
  }

  // Each route by its weight (plan/plan.ts).
  const share = (by: Route) => route[by];
  // What a page says and the questions it answers are both its meaning. Added up, a page would have three routes to be
  // found by where a passage has two and a symbol one, and what all three only brush would stand above it.
  const once = (by: Route) => (MEANT.some((l) => l.route === by) ? "meaning" : undefined);
  const shadow = await shadowedFiles(app, opts.spaces, ov.overlays);
  // A symbol hit and a chunk covering the same lines are the same evidence, and so are the pieces of one chat message.
  // Two segments of a chat are not: they only share the few messages that lead from one into the other (sources/chunk.ts).
  const sameLines = (a: Hit, b: Hit) => {
    const [from, to] = [Math.max(a.lineStart!, b.lineStart!), Math.min(a.lineEnd!, b.lineEnd!)];
    return from <= to && (a.sourceKind !== "chat" || [a, b].some((h) => h.lineStart === from && h.lineEnd === to));
  };
  const origins = new Map<string, string | null>();
  const originOf = async (id: string) => {
    if (!origins.has(id)) origins.set(id, (await one<{ origin_key: string | null }>(app.db, "select origin_key from sources where id = ?", id))?.origin_key?.replace(/#.*$/, "") ?? null);
    return origins.get(id)!;
  };
  if (opts.section) await markFiled(app, lists.flatMap((l) => l.items.map((i) => i.hit)), opts.section);
  const unopened = new Set<string>();
  const placed = (h: Hit) => (h.type === "page" && unopened.has(h.id) ? UNOPENED_PAGE_WEIGHT : 1) * (h.filed ? FILED : 1), lean = (h: Hit) => scope.lean(h) * placed(h);
  let inspected = 0, merged = 0, capped = 0;
  /** What is left of what was found, best first and `most` at most: what this reader may have, each thing once. `cap`: of one source, 0 for no limit. */
  const settle = async (found: Hit[], most: number, { lean, cap, room }: { lean: (h: Hit) => number; cap: number; room?: (h: Hit) => boolean }): Promise<Hit[]> => {
    // “仅私下” leaves here, for every caller: what `userId` may not be given now (kernel/identity/visibility/private.ts).
    const poolHits = await withoutPrivate(app, opts.userId, found, id => !!entry?.has(id));
    const visibleHits = opts.shared ? poolHits.filter(await opts.shared.filter(poolHits)) : poolHits;
    const weighed = await weigh(app, visibleHits.filter((h) => !(h.uri && shadow.get(h.spaceId)?.has(h.uri))), opts.spaces, opts.readers);
    for (const id of (await unopenedWikiPages(app, Date.now(), { hits: weighed, query })).keys()) unopened.add(id);
    for (const h of weighed) h.score *= lean(h);
    weighed.sort((a, b) => b.score - a.score);
    // A chunk of an original with an entry here is shown as the entry, checked through it, whoever else may read the original.
    const { hits, projected } = entry ? await projectEntryHits(app, opts.userId, weighed, entry) : { hits: weighed, projected: null };
    // Entries must be checked through their target. Filter before a hidden copy can claim the first
    // position, contribute its id to sameAs/elsewhere, or reach a reranker.
    const readable = opts.readers ? await visibleHitsFor(app, opts.readers, hits, entry ? entryResolver(app) : undefined) : hits;
    const out: Hit[] = [];
    const perSource = new Map<string, number>();
    // Different documents with identical text (copies, templates filled the same way): one is shown, the others are named on it.
    const same = new Map<string, Hit>();
    // The same chat or document captured into several spaces (each person's copy, per-reader ones too):
    // shown once, the others named on it.
    const sameThing = new Map<string, Hit>();
    for (const h of readable) {
      if (opts.visible && h.sourceId && !projected?.has(h) && !await opts.visible(h.sourceId)) continue;
      inspected++;
      const origin = h.type === "chunk" && h.sourceId ? await originOf(projected?.get(h) ?? h.sourceId) : null;
      const shown = origin ? sameThing.get(origin) : undefined;
      if (shown && shown.sourceId !== h.sourceId) {
        merged++;
        if (!shown.elsewhere?.some((s) => s.sourceId === h.sourceId)) (shown.elsewhere ??= []).push({ sourceId: h.sourceId!, title: h.title, spaceId: h.spaceId });
        continue;
      }
      const twin = h.type === "chunk" && h.hash && h.sourceKind !== "code" ? `${h.hash}#${h.lineStart}` : null;
      const first = twin ? same.get(twin) : undefined;
      if (first && first.sourceId !== h.sourceId) {
        merged++;
        if (!first.sameAs?.some((s) => s.sourceId === h.sourceId)) (first.sameAs ??= []).push({ sourceId: h.sourceId!, uri: h.uri!, title: h.title, spaceId: h.spaceId });
        continue;
      }
      if (h.type === "chunk" || h.type === "symbol") {
        const dup = out.find((o) => (o.type === "chunk" || o.type === "symbol") && o.sourceId === h.sourceId && sameLines(o, h));
        if (dup) {
          merged++;
          dup.score += h.score / 2;
          for (const v of h.via) if (!dup.via.includes(v)) dup.via.push(v);
          dup.places = { ...h.places, ...dup.places };
          if (h.type === "symbol" && dup.type === "chunk") dup.path = h.path;
          continue;
        }
        const n = perSource.get(h.sourceId!) ?? 0;
        if (cap && n >= cap) { capped++; continue; }
        perSource.set(h.sourceId!, n + 1);
      }
      if (room && !room(h)) { capped++; continue; }
      out.push(h);
      if (twin) same.set(twin, h);
      if (origin && !sameThing.has(origin)) sameThing.set(origin, h);
      if (out.length >= most) break;
    }
    return opts.admit ? opts.admit(out) : out;
  };

  const readOver = app.config.rerank.enabled && opts.rerank !== false ? opts.rerank ?? app.config.rerank.top : 0;
  const want = Math.max(limit, readOver);
  // Which of a kind that may only have a few come back is for the reranker to say: it is given some more of them.
  const some = scope.room(readOver ? 4 : 1);
  let out: Hit[];
  if (!opts.whole) out = await settle(fuse(lists.map((l) => ({ weight: share(l.route), items: l.items, once: once(l.route) }))), want, { lean, cap: opts.perSource ?? 3, room: some });
  else {
    const kept: Lane[] = [];
    for (const { weight, lanes } of apart(lists, share))
      kept.push({ weight, items: (await settle(fuse(lanes), opts.whole, { lean: placed, cap: 1 })).map((h, rank) => ({ key: searchResultRef(h), hit: h, rank, via: h.via[0] })) });
    // One found by what was noted of it is shown by those lines, wherever else it was found.
    const noted = new Map(kept.flatMap((l) => l.items.flatMap((i) => (i.hit.said ? [[i.key, i.hit] as const] : []))));
    const whole = fuse(kept.map((l) => ({ ...l, items: l.items.map((i) => ({ ...i, hit: noted.get(i.key) ?? i.hit })) })));
    for (const h of whole) h.score *= scope.lean(h);
    out = whole.sort((a, b) => b.score - a.score).filter(some).slice(0, want);
  }
  if (readOver) {
    const called = new Set(lists.flatMap((l) => l.items.flatMap((i) => (i.named ? [i.key] : []))));
    await rerankHits(app, query, out, opts, readOver, lean, (h) => called.has(`${h.type}:${h.id}`));
    const few = scope.room();
    out.splice(0, out.length, ...out.filter(few));
  }
  opts.chosenFrom?.(out.map((h) => ({ ref: searchResultRef(h), line: h.lineStart, score: h.score, rerank: h.rerank, lanes: h.places ?? {} })));
  recordSelection({ inspected, merged, capped, beforeLimit: out.length, returned: Math.min(limit, out.length), windowFull: out.length >= want });
  out.splice(limit);
  // Which notes shaped what was returned (the review list is ordered by this).
  if (opts.countNotes !== false) await countNoteHits(app, out.flatMap((h) => h.noteIds ?? []));
  for (const h of out) {
    delete h.noteIds;
    delete h.hash;
    delete h.said;
    delete h.places;
  }
  return out;
}

/**
 * Reorder the first `top` hits by the reranker's relevance, each as much as it counts for (in place). A chunk is read
 * whole, as the agent would read it; other hits by title and snippet. Without scores (off,
 * timed out, failed) the fused order stays; with too much waiting only the first of them are scored, and go before the rest.
 * What is `called` exactly what was asked for stays in front: its text need not say what it is called.
 */
async function rerankHits(app: App, query: string, hits: Hit[], opts: SearchOptions, top: number, lean: (h: Hit) => number, called: (h: Hit) => boolean) {
  const head = hits.slice(0, top);
  if (head.length < 2) return;
  const chunkIds = head.filter((h) => h.type === "chunk").map((h) => Number(h.id));
  const chunks = new Map(
    chunkIds.length
      ? (await all<{ id: number; text: string }>(app.db, `select id, text from chunks where id in (${chunkIds.map(() => "?").join(",")})`, ...chunkIds)).map((r) => [String(r.id), r.text])
      : [],
  );
  const candidates = head.map(h => ({
    type: h.type, id: h.id, spaceId: h.spaceId, sourceId: h.sourceId, sourceKind: h.sourceKind,
    text: `${h.path || h.title}\n${h.access === "check" || !h.said ? "" : `${h.said}\n`}${(h.type === "chunk" && h.access !== "check" && chunks.get(h.id)) || h.snippet}`.slice(0, 4000),
  }));
  const { scores, provider } = await rerankScores(app, query, candidates, { ...opts, aside: searchAside(app) });
  if (!scores) return;
  head.length = scores.length;
  head.forEach((h, i) => (h.rerank = provider === "local" ? Math.round(scores[i] * 1000) / 1000 : scores[i]));
  // Preserve the provider's raw relevance. External rerankers can also return negative scores.
  const relevance = (h: Hit) => {
    const score = h.rerank!;
    return score < 0 ? score / lean(h) : score * lean(h);
  };
  head.sort((a, b) => Number(called(b)) - Number(called(a)) || relevance(b) - relevance(a));
  hits.splice(0, head.length, ...head);
}
