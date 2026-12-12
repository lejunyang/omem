import { createHash, randomUUID } from "node:crypto";
import type { App } from "../../core/app.ts";
import { run, one } from "../../core/db.ts";
import { now } from "../../core/util.ts";
import { recallPurpose } from "../memory/recall-stats.ts";
import { extractLinks } from "../wiki/store.ts";
import type { Hit } from "./search.ts";
import { searchRun } from "./trace.ts";

export type SearchResult = { kind: Hit["type"]; ref: string; space: string; rank: number; score: number; via: string[] };
type Entry = { id: string; refs: Set<string>; opened: Set<string>; other: Set<string> };
type Turn = { userId: string; spaceId: string | null; spaces: number; recent: Entry[]; cited: Set<string> };
const turns = new WeakMap<App, Map<string, Turn>>();
const warn = (e: unknown) => console.warn("[omem] 检索使用记录失败：", (e as Error).message);

type SearchObserver = { search(query: string): void; open(refs: string[]): void; cite(refs: string[]): void };
const observers = new WeakMap<App, Map<string, SearchObserver>>();
/** Only paired turns subscribe; disabled pairing adds no queries or retained records. */
export function observeSearchRun(app: App, runId: string, observer: SearchObserver) {
  let map = observers.get(app);
  if (!map) observers.set(app, map = new Map());
  map.set(runId, observer);
  return () => map.delete(runId);
}

/** Answering scenes only; a mention's triage run is followed by an agent with input.mention. */
export function isSearchAnswer(kind: string, input: Record<string, unknown> = {}) {
  if (recallPurpose(typeof input.spec === "string" ? input.spec : null) !== "answer") return false;
  if (kind === "ask" || kind === "front") return !input.wake && !input.coordinate && !input.handoff;
  // 「下一步」（lineNext）和关注里帮着看的（listenAssist）也是在替人查东西，和有人找你的处理一样算回答。
  return kind === "guest" || kind === "lark-command" || kind === "first-look" || (kind === "agent" && (!!input.mention || !!input.lineNext || !!input.listenAssist));
}

export function beginSearchLog(app: App, ctx: { id: string; kind: string; input: Record<string, unknown>; userId: string; spaceId: string | null }) {
  if (!isSearchAnswer(ctx.kind, ctx.input)) return;
  let map = turns.get(app);
  if (!map) turns.set(app, map = new Map());
  try {
    const spaces = one<{ n: number }>(app.db, "select count(*) n from spaces where kind != 'worktree'")!.n;
    map.set(ctx.id, { userId: ctx.userId, spaceId: ctx.spaceId, spaces, recent: [], cited: new Set() });
  } catch (e) { warn(e); }
}

export function searchResultRef(hit: Hit) {
  if (hit.type === "page") return `page:${hit.spaceId}/${hit.path}`;
  if (hit.type === "memory") return `mem:${hit.id}`;
  if (hit.sourceId) return `src:${hit.sourceId}`;
  return `${hit.type}:${hit.id}`;
}

/** Called after retrieval: never reads the database or changes a result. */
export function recordSearch(app: App, query: string, spaces: string[] | undefined, hits: Hit[]) {
  const runId = searchRun.getStore();
  if (runId) observers.get(app)?.get(runId)?.search(query);
  const turn = runId ? turns.get(app)?.get(runId) : undefined;
  if (!runId || !turn) return;
  try {
    const id = randomUUID();
    const results: SearchResult[] = hits.slice(0, 10).map((h, i) => ({ kind: h.type, ref: searchResultRef(h), space: h.spaceId, rank: i + 1, score: h.score, via: h.via }));
    run(app.db, `insert into search_log(id, at, run_id, user_id, purpose, query, query_hash, spaces, results, top_score)
      values(?,?,?,?, 'answer',?,?,?,?,?)`, id, now(), runId, turn.userId, query.slice(0, 500), createHash("sha256").update(query).digest("hex"), spaces?.length ?? turn.spaces, JSON.stringify(results), hits[0]?.score ?? null);
    turn.recent.push({ id, refs: new Set(results.map(h => h.ref)), opened: new Set(), other: new Set() });
    if (turn.recent.length > 30) turn.recent.shift();
  } catch (e) { warn(e); }
}

/** A page can open evidence returned as chunks: related contains its already loaded source refs. */
export function recordSearchOpen(app: App, runId: string | null, ref: string, related: string[] = []) {
  if (runId) observers.get(app)?.get(runId)?.open([ref, ...related]);
  const turn = runId ? turns.get(app)?.get(runId) : undefined;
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
      run(app.db, "update search_log set opened = ? where id = ?", JSON.stringify([...opened]), entry.id);
      entry.opened = opened;
    }
    if (!matches.size) {
      const latest = turn.recent.at(-1)!;
      if (latest.other.has(ref)) return;
      run(app.db, "update search_log set opened_other = opened_other + 1 where id = ?", latest.id);
      latest.other.add(ref);
    }
  } catch (e) { warn(e); }
}

/** Shares the assistant-message citation extraction, also used for a run's final output. */
export function recordSearchCites(app: App, runId: string | null | undefined, text: string, spaceId?: string | null) {
  const turn = runId ? turns.get(app)?.get(runId) : undefined;
  const observer = runId ? observers.get(app)?.get(runId) : undefined;
  if (!turn && !observer) return;
  try {
    const cited = new Set<string>();
    for (const m of text.matchAll(/\b(src|mem):([A-Za-z0-9_-]+)/g)) cited.add(`${m[1]}:${m[2]}`);
    for (const link of extractLinks(text)) {
      const target = link.includes(":") ? link.replace(":", "/") : `${spaceId ?? turn?.spaceId}/${link}`;
      cited.add(`page:${target}`);
    }
    for (const ref of cited) turn?.cited.add(ref);
    observer?.cite([...cited]);
  } catch (e) { warn(e); }
}

export function finishSearchLog(app: App, runId: string) {
  const turn = turns.get(app)?.get(runId);
  if (!turn) return;
  try {
    const output = one<{ output: string }>(app.db, "select output from runs where id = ?", runId)?.output;
    // Parse JSON so the answer's newlines and quoted links are real text, rather than JSON escapes.
    const strings = (v: unknown): string[] => typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];
    if (output) for (const text of strings(JSON.parse(output))) recordSearchCites(app, runId, text);
    run(app.db, `update search_log set cited = (select json_group_array(distinct json_extract(h.value, '$.ref'))
      from json_each(search_log.results) h where json_extract(h.value, '$.ref') in (select value from json_each(?))) where run_id = ?`, JSON.stringify([...turn.cited]), runId);
  } catch (e) { warn(e); }
  finally { turns.get(app)?.delete(runId); }
}

/** One indexed batch per hourly cleanup; leaves time for other work between batches. */
export function pruneSearchLog(app: App, at = Date.now()) {
  return Number(run(app.db, "delete from search_log where id in (select id from search_log where at < ? order by at limit 2000)", new Date(at - 30 * 86400_000).toISOString()).changes);
}
