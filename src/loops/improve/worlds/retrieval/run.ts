import { seqFlatMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import type { Config } from "../../../../core/config.ts";
import { scopeFor } from "../../../../core/users.ts";
import { newId } from "../../../../core/util.ts";
import { beginSearchLog, discardSearchLog } from "../../../../context/search/search-log.ts";
import { search, type Hit, type SearchOptions } from "../../../../context/search/search.ts";
import { searchRun, traceSearch, type Selection } from "../../../../context/search/trace.ts";
import { entryResolver } from "../../../../context/sources/shared/access.ts";
import { hitFilter, visibleHits } from "../../../../kernel/identity/visibility.ts";
import { ROUTES } from "../../../../context/search/plan/plan.ts";
import { passageReader, type Found } from "./passages.ts";
import type { Query } from "./queries.ts";

/** How a configuration retrieves differently: options of the search itself, and the reranker's settings while it runs. */
export type RetrievalConfig = {
  key: string;
  label: string;
  search?: Pick<SearchOptions, "routes" | "only" | "perSource" | "rerank">;
  rerank?: Partial<Config["rerank"]>;
};
export type Answer = { found: Found[]; ms: number; /** Parts of this search that did not finish (its order is not what the configuration gives). */ late: string[] };
/** One configuration's results, in the order of the queries. */
export type ConfigRun = { config: RetrievalConfig; answers: Answer[] };

/** How many results are looked at, and pooled for judging. */
export const DEPTH = 20;
const only = (...on: string[]) => Object.fromEntries(Object.keys(ROUTES).map((r) => [r, on.includes(r)])) as NonNullable<SearchOptions["routes"]>;

export const CONFIGS: RetrievalConfig[] = [
  { key: "now", label: "现在的设置" },
  { key: "text", label: "只用全文", search: { routes: only("fts", "text"), rerank: false } },
  { key: "vector", label: "只用向量", search: { routes: only("vector", "asks"), rerank: false } },
  { key: "fused", label: "融合，不重排", search: { rerank: false } },
  { key: "rerank", label: "融合后重排", rerank: { enabled: true } },
];

/** One recall route by itself, its results neither capped per source nor reranked. */
export const LANES: RetrievalConfig[] = ([
  ["fts", "全文", ["sources"], "fts"],
  ["vector", "语义", ["sources"], "vector"],
  ["symbol", "符号", ["code"], "symbol"],
  ["page", "知识页", ["pages"], "text"],
  ["memory", "记忆", ["memory"], "text"],
  ["requirement", "需求点", ["requirements"], "text"],
  ["definition", "口径", ["definitions"], "text"],
  ["item", "事项", ["items"], "text"],
  ["said", "内容语义", ["definitions", "pages", "memory", "requirements", "items"], "vector"],
  ["asks", "问法语义", ["sources", "pages", "memory"], "asks"],
  ["names", "原名", ["definitions"], "names"],
  ["findings", "整理结果", ["sources"], "findings"],
  ["plugins", "插件", ["sources", "pages", "memory"], "plugins"],
] as const).map(([key, label, only_, route]) => ({ key, label, search: { only: [...only_], routes: only(route), rerank: false, perSource: 0 } }));

/** The spaces a query is asked in, as far as this person may read them; undefined is every space. */
export const spacesOf = async (app: App, userId: string, spaces: string[] | null) => await scopeFor(app, userId, spaces) ?? undefined;

/**
 * One search the way the assistant's tool runs it (app/tools/search.ts), inside a turn that answers, so that pages
 * nobody opens rank lower as they do for it. Nothing it does reaches the next query: the search log and the counts of
 * pages shown are written by the tool, not here; counting notes is off; without the Feishu module nobody asks Feishu
 * about a document's readers.
 */
export async function askAs(app: App, userId: string, text: string, spaces: string[] | undefined, options: Partial<SearchOptions> = {}): Promise<{ hits: Hit[]; late: string[]; timeouts: string[]; selection?: Selection; usedHistory: boolean }> {
  const entryOf = entryResolver(app), id = newId("rq"), turn = { id, kind: "ask", input: {}, userId, spaceId: null };
  await beginSearchLog(app, turn);
  try {
    // A parallel query may finish at the same time. Observe only this query, outside all run logs.
    const late: string[] = [], timeouts: string[] = [];
    let selection: Selection | undefined, usedHistory = false;
    const hits = await traceSearch(app, text, spaces, () => searchRun.run(id, async () => search(app, text.slice(0, 500), {
      limit: DEPTH, ...options, userId, spaces, visible: await hitFilter(app, userId, entryOf), entries: true, record: false, countNotes: false,
      routes: { ...options.routes, uses: !!options.experienceBefore && !!options.conversationId && options.routes?.uses !== false },
    })), { isolated: true, observe: trace => {
      selection = trace.selection;
      usedHistory = trace.stages["uses.lookup"]?.status === "ok";
      for (const [name, stage] of Object.entries(trace.stages)) {
        if (stage.status !== "ok") late.push(name);
        if (stage.status === "timeout") timeouts.push(name);
      }
    } });
    if (app.config.rerank.enabled && options.rerank !== false && hits.length > 1 && !late.includes("rerank")
      && hits.slice(0, app.config.rerank.top).some(h => h.rerank === undefined)) late.push("rerank");
    return { hits: await visibleHits(app, userId, hits, entryOf), late, timeouts, selection, usedHistory };
  } finally { discardSearchLog(app, id); }
}

/** Every query under one configuration, one after another. A search with a part missing is run once more, then reported. */
export async function runConfig(app: App, queries: readonly Query[], config: RetrievalConfig): Promise<ConfigRun> {
  const was = app.config.rerank, read = passageReader(app), entryOf = entryResolver(app);
  // What is measured is the order, not whether it came in time.
  app.config.rerank = { ...was, timeoutMs: 120_000, ...config.rerank };
  const answers: Answer[] = [];
  try {
    for (const q of queries) {
      const once = async () => {
        const started = performance.now();
        const { hits, late } = await askAs(app, q.userId, q.text, await spacesOf(app, q.userId, q.spaces), config.search);
        return { found: await seqFlatMap(hits, (h) => read(h, entryOf)), ms: Math.round(performance.now() - started), late };
      };
      const first = await once();
      answers.push(first.late.length ? await once() : first);
    }
  } finally { app.config.rerank = was; }
  return { config, answers };
}
