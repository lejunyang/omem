import { excerptText } from "../shared/addresses/visibility.ts";
import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, dbTurn } from "../../core/db.ts";
import { queryTerms, terms } from "./tokenize.ts";
import { matchedAsk } from "./asks.ts";
import { nearOwners } from "./vectors/near.ts";
import { anyUses, useMatches } from "./uses/uses.ts";
import { embedQuery, embeddingSpaces, vectorSearch } from "./vectors/embeddings.ts";
import { anyFindings, findingMatches } from "./vectors/finding-vectors.ts";
import type { PageSection } from "./vectors/page-vectors.ts";
import { retrieve, pluginHitFilter, type SharedSearchAccess, type Retrieved } from "./providers.ts";
import { rerankScores } from "./rerank.ts";
import { countNoteHits, LEVEL_WEIGHT, noteFactor, notesOf, notesOn, noteText, type Level, type SourceNote } from "../sources/intake/attention.ts";
import { levelSql } from "../sources/intake/level-sql.ts";
import { citeBoost, citeCounts } from "../sources/links/cites.ts";
import { inlinePrefix } from "../sources/links/inline.ts";
import { catalog, sourcesUnder } from "../sources/catalog.ts";
import { SOURCE_KINDS } from "../sources/store.ts";
import { pieces } from "../sources/chunk.ts";
import { queryText } from "./text-query.ts";
import { searchRows } from "./read-process.ts";
import { recordSelection, searchStage, traceSearch, type TraceOptions } from "./trace.ts";
import { withoutPrivate } from "../../kernel/identity/visibility/private.ts";
import { spacesWithCapabilityFor, visibleHitsFor } from "../../kernel/identity/visibility/readers.ts";
import { refsVisible } from "../sources/findings.ts";
import { entryResolver } from "../sources/shared/access.ts";
import { type Candidate } from "./candidates.ts";
import { recordCandidates, searchAside, searchResultRef, unopenedWikiPages } from "./search-log.ts";
import { entryScope, projectEntryHits } from "./entry-hits.ts";
import { andNot, searchOff, sourceColumns, type SearchOff } from "./context-off.ts";
import { closedClassOf } from "../../kernel/modules/context-classes.ts";
import { now } from "../../core/util.ts";

export type HitType = "chunk" | "page" | "memory" | "symbol" | "requirement";
export type Hit = {
  type: HitType;
  /** chunk: chunk id; page: space/slug; memory: memory id; symbol: source id#qname; requirement: node id */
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
  /** What was noted of these lines when they were read (vectors/finding-vectors.ts), the first line of `snippet`. For the reranker; not returned: whoever hides the snippet hides this. */
  said?: string;
  /** Replay (agents/replay-view.ts): the document or page changed after the question's time. */
  later?: boolean;
  /** The reranker's relevance when it reordered this hit (search/rerank.ts). */
  rerank?: number;
  /** The retrieval question that contributed this hit. */
  matchedAsk?: string;
  /** The heading of the part of a page its snippet is from ("" before the first). */
  section?: string;
  /** A share entry's hit whose Feishu access is not known yet: title and hint only, no text (entry-hits.ts). */
  access?: "check";
};

export type SearchOptions = {
  userId: string;
  /** A delegated tool call must satisfy both readers before deduplication, reranking and truncation. */
  readers?: readonly string[];
  /** Additional sharing rules for sending candidates to a plugin (federation). */
  shared?: SharedSearchAccess;
  /** Origins of the query material, independent of the spaces searched. Null means an unknown origin. */
  sourceSpaces?: readonly string[] | null;
  spaces?: string[];
  types?: HitType[];
  limit?: number;
  /** Max hits from one source (keeps result lists diverse). 0 = unlimited. */
  perSource?: number;
  includeHistory?: boolean;
  sourceKinds?: string[];
  /** Also return sources marked “ignore” (looking for one on purpose). */
  includeIgnored?: boolean;
  /** Disable individual recall routes (evaluation and debugging). `fts` is the words of materials, `text` those of pages, memories and requirement points. */
  routes?: { fts?: boolean; text?: boolean; vector?: boolean; symbol?: boolean; plugins?: boolean; uses?: boolean; findings?: boolean };
  /** false: do not retain query diagnostics or attach them to a run (browser context). */
  record?: boolean;
  /** Correlate concurrent branches with the tool call that started them. */
  observe?: TraceOptions["observe"];
  /** Evaluation only. Require a known, different conversation of this reader before this timestamp. */
  experienceBefore?: string;
  /** false: the notes that shaped the result are not counted for the review list (a measurement is not someone looking). */
  countNotes?: boolean;
  /** The conversation this is asked in: what its own turns used is not looked up again (uses/uses.ts). */
  conversationId?: string | null;
  /** Of what was used before (uses/uses.ts), only what came from this place, asked this near at least; found with the vector route off too. */
  usesFrom?: { origin: string; near: number };
  /** RRF weight of the full-text route when dense vectors are also used. */
  ftsWeight?: number;
  /** Only sources below this catalog node of a space (sources/catalog.ts); pages and memories are left out. */
  under?: { space: string; node: string };
  /** Only these sources (pages and memories left out), like `under`: what a member reads of their groups (auth/chat-readers.ts). */
  sourceIds?: string[];
  /** false: keep the fused order even when reranking is on (settings → 检索). */
  rerank?: boolean;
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
/** Passages taken in by what was noted when they were read, for a search of the usual length. */
const FINDINGS = 24;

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
 * Pick the most query-dense window of a chunk as a readable snippet. `inLines`: with long lines too. One longer than the
 * snippet is looked into, and the first line picked for its words is in it, what comes before as far as there is room.
 */
export function snippet(text: string, query: string, size = 360, keepWholeRefs = false, inLines = false): string {
  if (text.length <= size) return text.trim();
  const lines: string[] = [], starts: number[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    for (const part of inLines && line.length > size ? pieces(line, size / 4) : [line]) { lines.push(part); starts.push(at); at += part.length; }
    at++;
  }
  let from = 0;
  // Spaces between lines separate terms. Count each line once, then slide a four-line sum.
  // If the first window contains every line, no later window can beat it.
  if (inLines || lines.length > 4) {
    const qs = new Set(terms(query));
    const counts = lines.map((line) => terms(line).filter((t) => qs.has(t)).length);
    let best = 0, score = 0, bestScore = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      score += counts[i] - (counts[i + 4] ?? 0);
      if (score >= bestScore) { // Traversing backwards, keep the earlier window on ties.
        best = i;
        bestScore = score;
      }
    }
    from = Math.max(0, best - 1);
    if (inLines && bestScore) {
      let last = Math.min(best + 3, lines.length - 1);
      while (!counts[last]) last--;
      while (!counts[from] && starts[last] + lines[last].length - starts[from] > size) from++;
    }
  }
  const out = text.slice(starts[from]);
  return (from ? "…" : "") + inlinePrefix(out, size, keepWholeRefs).trim() + (out.length > size ? "…" : "");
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
    h.notes = await seqMap(on, async (n) => {
      if (readers && n.ref?.includes("src:") && !await refsVisible(app, readers, [n.ref], spaces)) return noteText({ ...n, ref: null });
      return noteText(n) + await correction(app, n, spaces, (readers?.length ?? 0) > 1);
    });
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

type Ranked = { key: string; hit: Omit<Hit, "score" | "via">; rank: number; via: string; weight?: number };

type ChunkRow = { id: number; space_id: string; title: string; path: string; source_id: string; uri: string; kind: string; line_start: number; line_end: number; text: string; stitle: string; attention: string | null; hash: string };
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
  };
}
type PageRow = { id: string; space_id: string; slug: string; title: string; summary: string; body: string; asks?: string };
function pageRows(app: App, stage: string, ids: string[]) {
  return searchRows<PageRow & { kind: string }>(app, stage,
    "select id,space_id,slug,title,summary,body,kind from pages where id in (select value from json_each(?))", JSON.stringify(ids));
}
/** `section`: the stretch of the page nearest the question (vectors/page-vectors.ts), shown after the summary. */
function pageHit(r: PageRow, query: string, keepWholeRefs: boolean, section?: PageSection): Ranked["hit"] {
  const body = excerptText(r.body);
  const said = section ? snippet(body.split("\n").slice(section.from - 1, section.to).join("\n"), query, 260, keepWholeRefs) : "";
  return {
    type: "page", id: r.id, spaceId: r.space_id, title: r.title, path: r.slug,
    snippet: said ? `${r.summary ? inlinePrefix(r.summary, 200, keepWholeRefs) + "\n" : ""}${said}` : r.summary || snippet(body, query, 360, keepWholeRefs),
    ...(said ? { section: section!.heading } : {}), ...matchedAsk(r.asks, query),
  };
}
type MemoryRow = { id: string; space_id: string; kind: string; subject: string; content: string; status: string; asks?: string };
function memoryHit(r: MemoryRow, query = ""): Ranked["hit"] {
  return { type: "memory", id: r.id, spaceId: r.space_id, title: r.subject || r.kind, path: r.kind, snippet: r.content, status: r.status, ...matchedAsk(r.asks, query) };
}

/** Bounded primary-key reads. Source ids reuse a ranked chunk when possible, then the source/ord index. */
async function hydrateRoute(app: App, query: string, opts: SearchOptions, route: Retrieved, best: Map<string, string>, under: Set<string> | null, off: SearchOff) {
  const keepWholeRefs = (opts.readers?.length ?? 0) > 1;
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
  const chunkIds = [...ids("chunk"), ...ids("source").flatMap(id => chunks.get(id) ?? [])];
  if (chunkIds.length) {
    // A plugin's refs into a closed subclass are not read (search/context-off.ts).
    const closed = andNot(off.sources, sourceColumns("s"));
    const rows = await searchRows<ChunkRow>(app, "plugin.chunks",
      `select c.id, c.space_id, c.title, c.path, c.source_id, s.uri, s.kind, s.title stitle, c.line_start, c.line_end, c.text, ${levelSql()} attention, s.hash
       from chunks c join sources s on s.id=c.source_id where c.id in (select value from json_each(?)) and s.deleted_at is null${closed.sql}`, JSON.stringify(chunkIds), ...closed.params);
    for (const r of rows) if ((!under || under.has(r.source_id)) && (!opts.sourceKinds || opts.sourceKinds.includes(r.kind)) &&
      (opts.includeIgnored || r.attention !== "ignore")) add(chunkHit(r, query, keepWholeRefs));
  }
  const pages = ids("page");
  if (pages.length) {
    const rows = await pageRows(app, "plugin.pages", pages);
    // A plugin's refs to a page of a closed subclass are dropped here, before they are ranked (search/context-off.ts).
    for (const r of rows) if (!off.pages.length || !closedClassOf("pages", r)) add(pageHit(r, query, keepWholeRefs));
  }
  const memories = ids("memory");
  if (memories.length) {
    const rows = await searchRows<MemoryRow>(app, "plugin.memories",
      `select id,space_id,kind,subject,content,status from memories where id in (select value from json_each(?)) ${opts.includeHistory ? "" : "and status='active'"}`, JSON.stringify(memories));
    for (const r of rows) add(memoryHit(r));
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
  const hits = await traceSearch(app, query, opts.spaces, () => searchInner(app, query, opts, (list) => { from = list; }), { observe: opts.observe });
  await recordCandidates(app, "search", hits.length, from);
  return hits;
}

/** `chosenFrom`: told what the answer was cut from, in its order. */
async function searchInner(app: App, query: string, input: SearchOptions, chosenFrom?: (list: Candidate[]) => void): Promise<Hit[]> {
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
  const pool = Math.max(60, limit * 4);
  const types = new Set<HitType>(opts.types ?? ["chunk", "page", "memory", "symbol", "requirement"]);
  // Kinds that are off are not searched, and their subclasses in sources and pages are left out of every
  // route below before candidates are read (search/context-off.ts). With everything on, nothing changes.
  const off = searchOff();
  for (const t of off.types) types.delete(t);
  const lists: Ranked[][] = [];
  const searchTerms = queryTerms(query);
  const match = searchTerms.length > 0;

  const route = { fts: true, text: true, vector: true, symbol: true, uses: true, findings: true, ...opts.routes };
  // A folder of the catalog: its sources only.
  const underIds = opts.under ? sourcesUnder(await catalog(app, opts.under.space), opts.under.node) : (opts.sourceIds ?? null);
  if (underIds) for (const t of ["page", "memory", "requirement"] as const) types.delete(t);
  const plugins = opts.routes?.plugins !== false && app.config.search.retrievers.length ? dbTurn(() => retrieve(app, query, opts, types, excluded)) : null;
  const inUnder = underIds ? new Set(underIds) : null;
  const underParams = underIds ? [JSON.stringify(underIds)] : [];
  // Originals outside a source list would only be dropped after the queries: leave them out of the queries.
  const opened = entry ? [...entry.values()].filter(s => !inUnder || inUnder.has(s.originalId)) : undefined;
  // Passages by their words take the longest: asked for while the rest is, one after the other, and put in front of it below.
  const byWords = match && types.has("chunk") && route.fts ? queryText(app, "fts", "chunk", { terms: searchTerms, spaces: opts.spaces, limit: pool, visibility: { excludeSpaces: ov.exclude, sourceKinds: opts.sourceKinds, sourceIds: underIds ?? undefined, includeIgnored: opts.includeIgnored, ...(opened?.length ? { entrySources: opened.map(s => ({ originalId: s.originalId, entryId: s.entryId })) } : {}), ...(off.sources.length ? { excludeClasses: off.sources } : {}) } }).then((rows) =>
    rows.map(({ data: r }, i): Ranked => ({ key: `chunk:${r.id}`, rank: i, via: "全文", hit: chunkHit(r, query, keepWholeRefs) }))) : null;
  // What goes wrong there is thrown where it is awaited.
  byWords?.catch(() => {});

  if ((types.has("chunk") || types.has("symbol")) && route.symbol) {
    const idents = [...new Set(query.match(/[A-Za-z_$][\w$]{2,}/g) ?? [])];
    if (idents.length) {
      const sf = spaceFilter("y.space_id", opts.spaces, ov.exclude);
      const closed = andNot(off.sources, sourceColumns("s"));
      const rows = await searchRows<{ source_id: string; space_id: string; name: string; qname: string; kind: string; line_start: number; line_end: number; signature: string; uri: string }>(
        app, "symbol",
        `select y.source_id, y.space_id, y.name, y.qname, y.kind, y.line_start, y.line_end, y.signature, s.uri
         from symbols y join sources s on s.id = y.source_id
         where lower(y.name) in (${idents.map(() => "?").join(",")}) ${sf.sql}${underIds ? " and y.source_id in (select value from json_each(?))" : ""} and s.deleted_at is null${closed.sql}
         order by y.exported desc, (y.line_end - y.line_start) desc limit 30`,
        ...idents.map((i) => i.toLowerCase()),
        ...sf.params,
        ...underParams,
        ...closed.params,
      );
      lists.push(
        rows.map((r, i) => ({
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
          },
        })),
      );
    }
  }

  if (match && types.has("page") && route.text) {
    const rows = (await queryText(app, "pages", "page", { terms: searchTerms, spaces: opts.spaces, limit: pool, ...(off.pages.length ? { visibility: { excludeClasses: off.pages } } : {}) })).map(r => r.data);
    lists.push(
      rows.map((r, i) => ({
        key: `page:${r.id}`,
        rank: i,
        via: "知识页",
        hit: pageHit(r, query, keepWholeRefs),
      })),
    );
  }

  // Requirement points (items/requirements.ts): the title is the path in the tree; test points are not indexed.
  if (match && types.has("requirement") && route.text) {
    const rows = (await queryText(app, "requirements", "requirement", { terms: searchTerms, spaces: opts.spaces, limit: pool })).map(r => r.data);
    lists.push(
      rows.map((r, i) => ({
        key: `requirement:${r.id}`,
        rank: i,
        via: "需求点",
        hit: { type: "requirement", id: r.id, spaceId: r.space_id, title: r.title, path: r.kind, snippet: snippet(`${r.body}\n${r.acceptance}`.trim() || r.title, query, 360, keepWholeRefs) },
      })),
    );
  }

  if (match && types.has("memory") && route.text) {
    const rows = (await queryText(app, "memories", "memory", { terms: searchTerms, spaces: opts.spaces, limit: pool, visibility: { includeHistory: opts.includeHistory } })).map(r => r.data);
    lists.push(
      rows.map((r, i) => ({
        key: `memory:${r.id}`,
        rank: i,
        via: "记忆",
        hit: memoryHit(r, query),
      })),
    );
  }

  /** Ranked passages of the vector routes, read back with what this search covers. */
  const passages = async (stage: string, ids: number[], via: string): Promise<Ranked[]> => {
    const closed = andNot(off.sources, sourceColumns("s"));
    const rows = await searchRows<ChunkRow & { deleted_at: string | null }>(
      app, stage,
      `select c.id, c.space_id, c.title, c.path, c.source_id, s.uri, s.kind, s.title stitle, c.line_start, c.line_end, c.text, s.deleted_at, ${levelSql()} attention, s.hash
         from chunks c join sources s on s.id = c.source_id where c.id in (${ids.map(() => "?").join(",")})${closed.sql}`,
      ...ids,
      ...closed.params,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    const kinds = opts.sourceKinds ? new Set(opts.sourceKinds) : null;
    return ids
      .map((id) => byId.get(id))
      .filter((r): r is NonNullable<typeof r> => !!r && !r.deleted_at && (!excluded.has(r.space_id) || !!entry?.has(r.source_id)) && (!kinds || kinds.has(r.kind)) && (opts.includeIgnored || r.attention !== "ignore") && (!inUnder || inUnder.has(r.source_id)))
      .map((r, i) => ({ key: `chunk:${r.id}`, rank: i, via, hit: chunkHit(r, query, keepWholeRefs) }));
  };
  if (types.has("chunk") && route.vector) {
    // Kinds not asked for are skipped in the scan: dropped afterwards they would have taken the places of the ones that were.
    const skip = opts.sourceKinds ? [...off.sources, ...SOURCE_KINDS.filter((k) => !opts.sourceKinds!.includes(k)).map((kind) => ({ kind }))] : off.sources;
    const vec = await vectorSearch(app, query, opts.spaces, underIds ? pool * 5 : pool, opts.sourceSpaces, opened, skip).catch(() => []);
    if (vec.length) lists.push(await passages("vector.hydrate", vec.map((v) => v.chunkId), "语义"));
  }

  // Pages by their questions and their own text, memories by their questions (vectors/near.ts), what questions put
  // like this one came to rest on before (uses/uses.ts), and passages by what was noted when they were read
  // (vectors/finding-vectors.ts). A library with none of them keeps the lists and scores it had.
  const near = embeddingSpaces(app, opts.spaces ?? null), kept = !!embeddingSpaces(app, null);
  if ((route.vector || route.findings || opts.usesFrom || opts.experienceBefore) && app.config.embeddings.provider !== "none" && (!near || near.length)) {
    let made: Promise<Float32Array | null> | undefined;
    const vector = () => (made ??= dbTurn(() => embedQuery(app, query, "query", near, opts.sourceSpaces)).catch(() => null));
    const owners = !route.vector ? [] : await nearOwners(app, { vector, types, spaces: near ?? undefined, limit: pool, includeHistory: opts.includeHistory, closed: off.pages });
    const pages = new Map(owners.filter(h => h.type === "page").map(h => [h.id, h])), memories = owners.filter(h => h.type === "memory").map(h => h.id);
    const byKey = new Map<string, Ranked["hit"]>();
    if (pages.size) for (const r of await pageRows(app, "asks.pages", [...pages.keys()])) byKey.set("page:" + r.id, pageHit(r, query, keepWholeRefs, pages.get(r.id)?.section));
    if (memories.length) for (const r of await searchRows<MemoryRow>(app, "asks.memories", `select id,space_id,kind,subject,content,status from memories where id in (select value from json_each(?)) ${opts.includeHistory ? "" : "and status='active'"}`, JSON.stringify(memories))) byKey.set("memory:" + r.id, memoryHit(r));
    if (owners.length) lists.push(owners.flatMap((v, rank) => {
      const key = v.type + ":" + v.id, hit = byKey.get(key);
      return hit && !excluded.has(hit.spaceId) ? [{ key, rank, via: v.via, hit: { ...hit, ...(v.matchedAsk ? { matchedAsk: v.matchedAsk } : {}) } }] : [];
    }));
    if (route.uses && app.config.search.uses && types.has("chunk") && !opts.shared && !kept && await anyUses(app)) {
      const q = await vector();
      const used = q ? await searchStage("uses.lookup", () => useMatches(app, q, {
        limit: 24, at: opts.experienceBefore ?? now(), spaces: opts.spaces, conversationId: opts.conversationId, from: opts.usesFrom,
        ...(opts.experienceBefore ? { reader: opts.userId } : {}),
      })).catch(() => []) : [];
      if (used.length) lists.push(await passages("uses.hydrate", used.map((u) => u.chunkId), "以往用过"));
    }
    if (route.findings && types.has("chunk") && !opts.shared && await anyFindings(app)) {
      const q = await vector();
      const read = q ? await searchStage("findings.lookup", () => findingMatches(app, q, { limit: Math.max(FINDINGS, limit), spaces: near ?? undefined, sourceIds: underIds ?? undefined, kinds: opts.sourceKinds, closed: off.sources })).catch(() => []) : [];
      const said = new Map(read.map((f) => [String(f.chunkId), f.said]));
      if (read.length) lists.push((await passages("findings.hydrate", read.map((f) => f.chunkId), "整理结果")).map((r) =>
        said.get(r.hit.id) ? { ...r, hit: { ...r.hit, said: said.get(r.hit.id), snippet: `${said.get(r.hit.id)}\n${r.hit.snippet}` } } : r));
    }
  }

  if (byWords) lists.unshift(await byWords);

  if (plugins) {
    const existing = lists.flat().filter(r => r.hit.type === "chunk").sort((a, b) => a.rank - b.rank);
    const best = new Map<string, string>();
    for (const { hit } of existing) if (!best.has(hit.sourceId!)) best.set(hit.sourceId!, hit.id);
    for (const route of await plugins) lists.push(await hydrateRoute(app, query, opts, route, best, inUnder, off));
  }

  // Reciprocal rank fusion: robust, parameter-light, explains itself ("via").
  // Dense retrieval is markedly stronger on natural-language questions, so the
  // lexical list gets a lower weight when both exist; it still decides exact
  // names, rare terms and code identifiers (the symbol route keeps full weight).
  const hasVector = lists.some((l) => l[0]?.via === "语义");
  const ftsWeight = hasVector ? (opts.ftsWeight ?? 0.5) : 1;
  const fused = new Map<string, Hit>();
  for (const list of lists)
    for (const item of list) {
      const prev = fused.get(item.key);
      const add = (item.via === "全文" ? ftsWeight : 1) / (RRF_K + item.rank + 1);
      if (prev) {
        prev.score += add;
        prev.places![item.via] ??= item.rank;
        if (item.hit.matchedAsk) prev.matchedAsk = item.hit.matchedAsk;
        if (item.hit.section !== undefined) Object.assign(prev, { snippet: item.hit.snippet, section: item.hit.section });
        if (item.hit.said) Object.assign(prev, { snippet: item.hit.snippet, said: item.hit.said });
        if (!prev.via.includes(item.via)) prev.via.push(item.via);
      } else fused.set(item.key, { ...item.hit, score: add, via: [item.via], places: { [item.via]: item.rank } });
    }
  const shadow = await shadowedFiles(app, opts.spaces, ov.overlays);
  // “仅私下” leaves here, for every caller: what `userId` may not be given now (kernel/identity/visibility/private.ts).
  const poolHits = await withoutPrivate(app, opts.userId, [...fused.values()], id => !!entry?.has(id));
  const visibleHits = opts.shared ? poolHits.filter(await opts.shared.filter(poolHits)) : poolHits;
  const weighed = await weigh(app, visibleHits.filter((h) => !(h.uri && shadow.get(h.spaceId)?.has(h.uri))), opts.spaces, opts.readers);
  const unopened = await unopenedWikiPages(app, Date.now(), { hits: weighed, query });
  for (const h of weighed) if (h.type === "page" && unopened.has(h.id)) h.score *= UNOPENED_PAGE_WEIGHT;
  weighed.sort((a, b) => b.score - a.score);
  // A chunk of an original with an entry here is shown as the entry, checked through it, whoever else may read the original.
  const { hits, projected } = entry ? await projectEntryHits(app, opts.userId, weighed, entry) : { hits: weighed, projected: null };
  // Entries must be checked through their target. Filter before a hidden copy can claim the first
  // position, contribute its id to sameAs/elsewhere, or reach a reranker.
  const readable = opts.readers ? await visibleHitsFor(app, opts.readers, hits, entry ? entryResolver(app) : undefined) : hits;
  // A symbol hit and a chunk covering the same lines are the same evidence, and so are the pieces of one chat message.
  // Two segments of a chat are not: they only share the few messages that lead from one into the other (sources/chunk.ts).
  const sameLines = (a: Hit, b: Hit) => {
    const [from, to] = [Math.max(a.lineStart!, b.lineStart!), Math.min(a.lineEnd!, b.lineEnd!)];
    return from <= to && (a.sourceKind !== "chat" || [a, b].some((h) => h.lineStart === from && h.lineEnd === to));
  };
  const out: Hit[] = [];
  const perSource = new Map<string, number>();
  const cap = opts.perSource ?? 3;
  const reranking = app.config.rerank.enabled && opts.rerank !== false;
  const want = reranking ? Math.max(limit, app.config.rerank.top) : limit;
  // Different documents with identical text (copies, templates filled the same way): one is shown, the others are named on it.
  const same = new Map<string, Hit>();
  // The same chat or document captured into several spaces (each person's copy, per-reader ones too):
  // shown once, the others named on it.
  const origins = new Map<string, string | null>();
  const originOf = async (id: string) => {
    if (!origins.has(id)) origins.set(id, (await one<{ origin_key: string | null }>(app.db, "select origin_key from sources where id = ?", id))?.origin_key?.replace(/#.*$/, "") ?? null);
    return origins.get(id)!;
  };
  const sameThing = new Map<string, Hit>();
  let inspected = 0, merged = 0, capped = 0;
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
    out.push(h);
    if (twin) same.set(twin, h);
    if (origin && !sameThing.has(origin)) sameThing.set(origin, h);
    if (out.length >= want) break;
  }
  if (reranking) await rerankHits(app, query, out, opts, unopened);
  chosenFrom?.(out.map((h) => ({ ref: searchResultRef(h), line: h.lineStart, score: h.score, rerank: h.rerank, lanes: h.places ?? {} })));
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
 * Reorder the first `rerank.top` hits by the reranker's relevance (in place). A chunk is read
 * whole, as the agent would read it; other hits by title and snippet. Without scores (off,
 * timed out, failed) the fused order stays; with too much waiting only the first of them are scored, and go before the rest.
 */
async function rerankHits(app: App, query: string, hits: Hit[], opts: SearchOptions, unopened: ReadonlyMap<string, number>) {
  const head = hits.slice(0, app.config.rerank.top);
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
    if (h.type !== "page" || !unopened.has(h.id)) return score;
    return score < 0 ? score / UNOPENED_PAGE_WEIGHT : score * UNOPENED_PAGE_WEIGHT;
  };
  head.sort((a, b) => relevance(b) - relevance(a));
  hits.splice(0, head.length, ...head);
}
