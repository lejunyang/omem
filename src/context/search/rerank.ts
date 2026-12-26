import type { App } from "../../core/app.ts";
import { searchPost } from "./api.ts";
import type { Config } from "../../core/config.ts";
import { loadLocalModel } from "./vectors/embeddings.ts";
import { pluginScores, selectedReranker, pluginHitFilter, type RerankCandidate, type SharedSearchAccess } from "./providers.ts";
import { readProcess, rerankKey, rerankProcesses } from "./read-process.ts";
import { searchStage } from "./trace.ts";
import { modelSource, onnxThreads, prepareLocalModel } from "./local-models.ts";
import { rerankers } from "../../kernel/modules/plugins/hooks/process-hooks.ts";

/**
 * Optional reranking: a cross-encoder (bge-reranker-v2-m3 by default, ONNX q8 through
 * transformers.js) reads the question together with each passage and gives a relevance in 0–1.
 * On T2Retrieval it lifts nDCG@10 of the fused list by 3–5 points (docs/v2/evaluation.md).
 *
 * Every question is shared out between the processes, and each scores its shares in the order they came: an agent
 * sends several searches at once, and one taken whole by one process would keep the next waiting twice as long.
 * A question is given only as many of its passages, from the first on, as fit in the time behind what is waiting
 * (`roomFor`), so it answers for fewer of them rather than for none after the whole wait: the scores are a shorter
 * list then. A call that still cannot finish within `rerank.timeoutMs` (waiting included) stops at the next
 * batch and returns null, and the caller keeps its own order. With `partial` it goes through the passages as given and returns the
 * scores of those it finished: for a caller that waits less than that.
 */
type Scorer = { key: string; score(query: string, passages: string[], deadline: number, partial?: boolean): Promise<number[] | null> };

let loaded: { key: string; scorer: Promise<Scorer | null>; failedAt?: number } | null = null;
let testScorer: Scorer | null = null;
let queue: Promise<unknown> = Promise.resolve();
const BATCH = 8;
/** Smaller for a partial answer: less is lost at the end of the time. */
const PARTIAL_BATCH = 4;
/** Left for a partial answer to come back from the search process before its caller stops waiting. */
const REPLY_MS = 50;
const lastProvider = new WeakMap<App, string | null>();
/** What settings → 检索 shows: whether the model loaded, and how the recent calls went. */
const stats = { state: "idle" as "idle" | "loading" | "ready" | "failed", error: "", calls: 0, timeouts: 0, /** Given fewer passages than asked, or none, for lack of time. */ cut: 0, lastMs: 0 };
/** What the local processes have before them, in passages, and how long one takes one of them lately (0: not known yet). */
const load = { ahead: 0, each: 0 };
/** How much of the time allowed a question may fill, with what waits before it; less when nobody waits for the answer, which leaves room for one somebody waits for. */
const FILL = 0.7;
const FILL_ASIDE = 0.4;
/**
 * How many of a question's passages fit in the time. None when it is not even a batch: so few tell little. With nothing
 * waiting there is always a batch, or one slow answer could keep all others out and never be measured again. On 896
 * reranks of a busy night this lost 3% of them instead of 21%, with 3 s to wait instead of 7 (docs/v2/evaluation.md).
 */
export function roomFor(wanted: number, o: { budgetMs: number; processes: number; aside?: boolean }, { ahead, each } = load): number {
  if (!each || wanted <= BATCH) return wanted;
  const room = Math.floor((o.budgetMs * (o.aside ? FILL_ASIDE : FILL) * o.processes) / each) - ahead;
  return room >= BATCH ? Math.min(wanted, room) : ahead ? 0 : BATCH;
}
/** Automatic memory recall since the service started: how often only some of the candidates, or none, were scored in time. */
const passive = { turns: 0, partial: 0, missed: 0 };
export function countPassiveRerank(gate: "rerank" | "partial" | "missed") {
  passive.turns++;
  if (gate !== "rerank") passive[gate]++;
}
/** Models that have scored at least once in this run of the service. */
const everReady = new Set<string>();

/** Scores the passages batch by batch until the deadline: all of them or null, and with `partial` those it got to, from the first on. */
export async function scoreInBatches(passages: string[], deadline: number, partial: boolean | undefined, score: (group: number[]) => Promise<number[]>): Promise<number[] | null> {
  const out: number[] = [];
  // Similar lengths together: a batch is padded to its longest pair. For a partial answer the given order counts.
  const order = passages.map((p, i) => ({ i, n: partial ? i : p.length })).sort((a, b) => a.n - b.n).map((x) => x.i);
  const size = partial ? PARTIAL_BATCH : BATCH;
  let took = 0;
  for (let at = 0; at < order.length; at += size) {
    const started = Date.now();
    // Another batch might end too late, and then the caller would get none of what is scored already.
    if (partial && at && started + took * 1.5 + REPLY_MS > deadline) return out;
    if (started > deadline) return null;
    const group = order.slice(at, at + size);
    const scores = await score(group);
    group.forEach((i, k) => (out[i] = scores[k]));
    took = Date.now() - started;
  }
  return out;
}

/** Loaded on first use and again when the model, threads or length change (settings apply without a restart). */
async function getScorer(app: App): Promise<Scorer | null> {
  if (testScorer) return testScorer;
  const key = rerankKey(app.config.rerank);
  // A failed load is tried again after a minute (the model may have been downloaded since).
  if (loaded && loaded.key === key && (!loaded.failedAt || Date.now() - loaded.failedAt < 60_000)) return loaded.scorer;
  const cfg = app.config.rerank;
  const entry: { key: string; scorer: Promise<Scorer | null>; failedAt?: number } = { key, scorer: Promise.resolve(null) };
  loaded = entry;
  stats.state = "loading";
  entry.scorer = loadLocalModel(cfg.model, async (mod, id) => {
    const opts = { dtype: "q8", session_options: { intraOpNumThreads: onnxThreads(cfg.threads) } };
    const [tok, model] = await Promise.all([mod.AutoTokenizer.from_pretrained(id), mod.AutoModelForSequenceClassification.from_pretrained(id, opts)]);
    stats.state = "ready";
    stats.error = "";
    return {
      key,
      score: (query, passages, deadline, partial) => scoreInBatches(passages, deadline, partial, async (group) => {
        const inputs = tok(group.map(() => query), { text_pair: group.map((i) => passages[i]), padding: true, truncation: true, max_length: cfg.maxTokens });
        const { logits } = await model(inputs);
        return Array.from(logits.data as Float32Array, (x) => 1 / (1 + Math.exp(-x)));
      }),
    } satisfies Scorer;
  }).catch((e) => {
    console.warn("[omem] 重排模型不可用，检索保持原来的顺序：", (e as Error).message);
    entry.failedAt = Date.now();
    stats.state = "failed";
    stats.error = (e as Error).message;
    return null;
  });
  return entry.scorer;
}

export async function apiScores(app: App, cfg: Config["rerank"], query: string, passages: string[], budget: number) {
  if (!cfg.api) throw new Error("请填写云端重排模型和接口");
  type Row = { index: number; relevance_score?: number; score?: number };
  const body = await searchPost(app, cfg.api, "rerank", "/rerank", {
    model: cfg.api.model, query: query.slice(0, 1000),
    // Estimate one token as two UTF-16 code units.
    documents: passages.map(p => p.slice(0, cfg.maxTokens * 2)), top_n: passages.length,
  }, AbortSignal.timeout(Math.min(cfg.api.timeoutMs, budget))) as {
    results?: Row[]; data?: Row[];
  };
  const results = body?.results ?? body?.data;
  if (!Array.isArray(results) || results.length !== passages.length) throw new Error("重排结果数量与候选不符");
  const scores: number[] = [];
  for (const r of results) {
    const score = r?.relevance_score ?? r?.score;
    if (!Number.isInteger(r?.index) || r.index < 0 || r.index >= passages.length ||
        scores[r.index] !== undefined || typeof score !== "number" || !Number.isFinite(score))
      throw new Error("重排结果的索引或分数无效");
    scores[r.index] = score;
  }
  return scores;
}

const lastCall = new WeakMap<App, { selected: string; lastMs: number; lastError: string | null }>();
/**
 * Each provider scores the candidates in input order. Only plugins have a local fallback.
 * The local model may score only the first of them when much is waiting: fewer scores than candidates.
 * `partial`: and the ones it got to when it runs out of time. `aside`: nobody waits for this answer.
 */
export async function rerankScores(app: App, query: string, candidates: RerankCandidate[],
  { timeoutMs, userId, shared, partial, aside, config: cfg = app.config.rerank }: { timeoutMs?: number; userId: string; shared?: SharedSearchAccess; partial?: boolean; aside?: boolean; config?: Config["rerank"] }) {
  if (!cfg.enabled || !candidates.length || !query.trim()) return { scores: null, provider: null };
  const started = Date.now();
  const budget = Math.min(timeoutMs ?? Infinity, cfg.timeoutMs);
  const selected = cfg.provider;
  let provider = selected;
  const passages = candidates.map(c => c.text);
  let scores: number[] | null = null;
  let error: string | null = null;
  try {
    if (selected === "api") {
      if (candidates.every(await pluginHitFilter(app, candidates, userId, shared)))
        scores = await apiScores(app, cfg, query, passages, budget);
    } else {
      const entry = selected.startsWith("plugin:") ? rerankers.get(selected.slice(7)) : undefined;
      if (entry && candidates.every(c => !entry.spaces.length || entry.spaces.includes(c.spaceId)) &&
          candidates.every(await pluginHitFilter(app, candidates, userId, shared))) {
        scores = await pluginScores(app, entry, query, candidates, userId, Math.max(1, Math.floor(budget / 2)));
      }
      if (!scores) {
        provider = "local";
        scores = await builtinScores(app, query, passages, Math.max(0, started + budget - Date.now()), cfg, partial, aside);
      }
    }
  } catch (e) { error = (e as Error).message; }
  lastCall.set(app, { selected, lastMs: Date.now() - started, lastError: error ?? (scores ? null : stats.error || "重排未返回分数") });
  lastProvider.set(app, scores ? provider : null);
  return { scores, provider: scores ? provider : null };
}

/** Loads the model ahead of the first question, in the process that will use it. */
export async function loadReranker(app: App) {
  const scorer = await getScorer(app);
  // The first score allocates the working memory; the question that comes first need not wait for that either.
  await scorer?.score(RERANK_TEST_QUERY, RERANK_TEST_DOCUMENTS, Infinity);
  return !!scorer;
}

/** osdk is still fetching the model and there is no other copy: nothing to load yet. Starts that download. */
function stillDownloading(model: string) {
  const src = modelSource(model);
  if (src.via !== "hub" || !src.osdk || !src.known) return false;
  void prepareLocalModel(model);
  return !!modelSource(model).syncing && !src.cached;
}

const fitting = new WeakMap<App, { again: boolean }>();
/**
 * Brings the local reranking processes in line with the settings (`rerank.processes`, `rerank.keepLoaded`). The
 * service calls it at start, when settings are saved and every minute, so a process that died, or a model that
 * finished downloading, does not wait for the next question. With another provider the processes are let go when idle.
 */
export async function fitRerankProcesses(app: App): Promise<void> {
  if (testScorer) return;
  const running = fitting.get(app);
  if (running) { running.again = true; return; }
  const state = { again: false };
  fitting.set(app, state);
  try {
    do {
      state.again = false;
      const cfg = app.config.rerank;
      const keep = cfg.enabled && cfg.provider === "local" && cfg.keepLoaded;
      if (keep && stillDownloading(cfg.model)) {
        stats.state = "loading";
        return;
      }
      if (keep && !everReady.has(cfg.model)) stats.state = "loading";
      try {
        const pool = readProcess(app, "rerank");
        await pool.fitRerank(cfg, keep);
        if (keep && pool.loaded) {
          everReady.add(cfg.model);
          stats.state = "ready";
          stats.error = "";
        }
      } catch (e) {
        console.warn("[omem] 重排模型没有提前装好：", (e as Error).message);
        if (!everReady.has(cfg.model)) {
          stats.state = "failed";
          stats.error = (e as Error).message;
        }
      }
    } while (state.again);
  } finally { fitting.delete(app); }
}

/**
 * One question's passages over `parts` processes, all of them or null. Every n-th by length: none of them
 * gets all the long ones, and similar lengths still end up in the same batch.
 */
async function scoreAcross(passages: string[], parts: number, score: (some: string[]) => Promise<number[] | null>): Promise<number[] | null> {
  if (parts < 2) return score(passages);
  const byLength = passages.map((p, i) => ({ i, n: p.length })).sort((a, b) => a.n - b.n).map((x) => x.i);
  const shares = Array.from({ length: parts }, (_, k) => byLength.filter((_, at) => at % parts === k));
  const scored = await Promise.all(shares.map((share) => score(share.map((i) => passages[i]))));
  const out: number[] = [];
  for (const [k, share] of shares.entries()) {
    if (!scored[k]) return null;
    for (const [at, i] of share.entries()) out[i] = scored[k][at];
  }
  return out;
}

async function builtinScores(app: App, query: string, passages: string[], timeoutMs?: number, cfg = app.config.rerank, partial = false, aside = false) {
  if (testScorer) return rerankLocally(app, query, passages, timeoutMs, cfg, partial);
  const model = cfg.model;
  // osdk first (local-models.ts): while it is downloading a model nothing has fetched before, searches
  // keep their own order instead of starting a second download next to it.
  if (stillDownloading(model)) {
    stats.state = "loading";
    return null;
  }
  const budget = Math.min(cfg.timeoutMs, timeoutMs ?? Infinity);
  stats.calls++;
  if (!everReady.has(model)) stats.state = "loading";
  const start = performance.now();
  const pool = readProcess(app, "rerank"), processes = Math.max(1, pool.ready(cfg));
  const given = partial ? passages : passages.slice(0, roomFor(passages.length, { budgetMs: budget, processes, aside }));
  if (given.length < passages.length) stats.cut++;
  if (!given.length) return null;
  // A partial answer counts from the first passage on, so it stays with one process.
  const parts = partial ? 1 : Math.max(1, Math.min(pool.ready(cfg), Math.floor(given.length / BATCH)));
  const { ahead } = load;
  // The first answer of a model has loading it in its time.
  const timed = everReady.has(model) && !partial;
  const measure = () => {
    if (!timed) return;
    const each = (performance.now() - start) / (ahead / processes + given.length / parts);
    load.each = load.each ? (load.each + each) / 2 : each;
  };
  load.ahead += given.length;
  try {
    const scores = await searchStage("rerank", () => scoreAcross(given, parts, (some) =>
      pool.request<number[] | null>({ op: "rerank", query, passages: some, config: { rerank: cfg }, timeoutMs: budget, partial }, budget)));
    stats.lastMs = Math.round(performance.now() - start);
    measure();
    if (scores) {
      everReady.add(model);
      stats.state = "ready";
      stats.error = "";
    } else stats.timeouts++;
    return scores;
  } catch (e) {
    const timedOut = (e as Error).name === "SearchTimeout";
    if (timedOut) { stats.timeouts++; measure(); }
    // The first calls can run out of time while the model is still being downloaded or loaded: that is
    // “loading”, not a failure. A model that does not load says so itself (read-worker.ts).
    if (timedOut && !everReady.has(model)) stats.state = "loading";
    else if (!timedOut) {
      stats.state = "failed";
      stats.error = (e as Error).message;
    }
    return null;
  } finally { load.ahead -= given.length; }
}

export async function rerankLocally(app: App, query: string, passages: string[], timeoutMs?: number, cfg = app.config.rerank, partial = false): Promise<number[] | null> {
  if (!cfg.enabled || !passages.length || !query.trim()) return null;
  const started = Date.now();
  const deadline = started + Math.min(cfg.timeoutMs, timeoutMs ?? Infinity);
  const run = queue.then(async () => {
    stats.calls++;
    const s = Date.now() > deadline ? null : await getScorer(app);
    const scores = s ? await s.score(query.slice(0, 1000), passages, deadline, partial) : null;
    if (scores) stats.lastMs = Date.now() - started;
    else if (Date.now() > deadline) stats.timeouts++;
    return scores;
  });
  queue = run.catch(() => {});
  return run.catch((e) => {
    console.warn("[omem] 重排失败，检索保持原来的顺序：", (e as Error).message);
    return null;
  });
}

export function rerankStatus(app: App) {
  const c = app.config.rerank;
  const entry = selectedReranker(app);
  const call = lastCall.get(app);
  const last = call?.selected === c.provider ? call : null;
  return { ...stats, passive: { ...passive }, ...(c.provider !== "api" && { processes: rerankProcesses(app) }), enabled: c.enabled, provider: c.enabled ? c.provider : null, lastProvider: last ? lastProvider.get(app) : null,
    kind: c.provider.startsWith("plugin:") ? "plugin" : c.provider,
    plugin: entry?.plugin ?? null, name: entry?.def.label ?? null,
    model: c.provider === "api" ? c.api?.model : c.provider === "local" ? c.model : null,
    lastMs: last?.lastMs ?? 0, lastError: last?.lastError ?? null,
    ...(c.provider === "api" && { state: last ? last.lastError ? "failed" : "ready" : "idle", error: last?.lastError ?? "" }),
    source: c.provider === "local" ? modelSource(c.model) : null };

}

export const RERANK_TEST_QUERY = "哪个句子说明今天的天气？";
export const RERANK_TEST_DOCUMENTS = ["今天晴朗，适合散步。", "图书馆每周一开放。", "明天可能下雨。", "这是一次接口检测。"];
export async function testReranker(app: App, cfg: Config["rerank"], userId: string) {
  const entry = cfg.provider.startsWith("plugin:") ? rerankers.get(cfg.provider.slice(7)) : undefined;
  if (cfg.provider.startsWith("plugin:") && !entry) throw new Error("重排提供者不可用");
  const spaceId = entry?.spaces[0] ?? "personal";
  const candidates = RERANK_TEST_DOCUMENTS.map((text, i) => ({ id: String(i), type: "memory" as const, spaceId, text }));
  const { scores, provider } = await rerankScores(app, RERANK_TEST_QUERY, candidates, { userId, config: { ...cfg, enabled: true } });
  if (!scores || provider !== cfg.provider) throw new Error(lastCall.get(app)?.lastError ?? "重排提供者未返回分数");
  return scores.map((score, index) => ({ index, score })).sort((a, b) => b.score - a.score);
}
/** Whether the model failed to load in this process (the read process tells the main one through an error). */
export const rerankLoadError = () => (stats.state === "failed" ? stats.error || "重排模型没有加载成功" : "");

/** Tests: a stand-in scorer (null turns it back to the model). */
export function setRerankerForTests(score: ((query: string, passages: string[]) => number[] | null) | null) {
  testScorer = score ? { key: "test", score: async (q, p) => score(q, p) } : null;
}
