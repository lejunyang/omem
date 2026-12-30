import type { App } from "../../../core/app.ts";
import { scopeFor } from "../../../core/users.ts";
import { truncate } from "../../../core/util.ts";
import { filterHits } from "../replay-view.ts";
import type { Hit, SearchOptions } from "../../../context/search/search.ts";
import { aliasTargets } from "../../../context/sources/links/duplicates.ts";
import { conversationOfRun } from "../../../kernel/asks/asks.ts";
import { hasExperience } from "../../../context/search/uses/uses.ts";
import { askAs } from "../worlds/retrieval/run.ts";
import type { Selection } from "../../../context/search/trace.ts";
import { type EvalCase, loadFrozen, resolveSet } from "./cases.ts";

/**
 * Retrieval on the owner's own questions, without running an agent (docs/v2/loops/evals.md “检索评测”).
 * What a case's original answer cited is that question's standard evidence; this asks today's index
 * the question (as of its time) and measures where that evidence lands: nDCG@10, Recall@10/50 and
 * MRR@10, computed as scripts/eval-retrieval.ts does on public data. It is the cheap first look
 * before a whole evaluation when the embedding or reranking model changes.
 *
 * A hit counts for a piece of evidence once (the first time it shows): a source's other chunks
 * further down add nothing. A chunk overlapping the cited lines is graded 2, another part of the
 * same source 1; a cited memory or page is 2.
 */
export type RetrievalOptions = {
  set?: string;
  caseIds?: string[];
  userId: string;
  /** false: the fused order without reranking, even when reranking is on. */
  rerank?: boolean;
  routes?: SearchOptions["routes"];
  ftsWeight?: number;
  /** Compare with the same reader's past uses, before this question and outside this conversation. */
  experience?: boolean;
};
export const skippedReasons = {
  evidence: "原答没有可核对的引用", history: "缺少可用的会话历史", timeout: "检索超时", partial: "有检索通道未完成", error: "检索出错",
};
type Skipped = { caseId: string; title: string; reason: keyof typeof skippedReasons; message: string; stages?: string[] };
export type RetrievalRow = {
  hits: number; strict10: number; strict50: number; firstStrictAt: number | null; later: boolean; selection?: Selection;
  caseId: string; title: string; gold: number; found10: number; found50: number; ndcg10: number; firstAt: number | null; missed: string[]; ms: number };
export type RetrievalReport = {
  total: number; skipped: Skipped[]; complete10: number; strictRecall10: number; empty: number; p95Ms: number;
  mode: string; cases: number; withoutEvidence: number; ndcg10: number; recall10: number; recall50: number; mrr10: number; avgMs: number; rows: RetrievalRow[] };

const dcg = (grades: number[]) => grades.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);

export async function evalRetrieval(app: App, opts: RetrievalOptions): Promise<RetrievalReport> {
  const { userId } = opts;
  const cases = await resolveSet(app, opts.caseIds ?? opts.set ?? "default", userId);
  const rows: RetrievalRow[] = [], skipped: Skipped[] = [];
  const spaces = await scopeFor(app, userId, null) ?? undefined;
  for (const c of cases) {
    const skip = (reason: Skipped["reason"], stages?: string[]) => skipped.push({ caseId: c.id, title: c.title, reason, message: skippedReasons[reason], stages });
    const gold = c.materials.gold;
    if (!gold.sources.length && !gold.memories.length && !gold.pages.length) {
      skip("evidence");
      continue;
    }
    const started = performance.now();
    try {
      const conversationId = opts.experience ? await conversationOfRun(app, c.baseRunId) : null;
      if (opts.experience && (!conversationId || !c.asOf || !await hasExperience(app, userId, c.asOf))) {
        skip("history");
        continue;
      }
      const result = await askAs(app, userId, c.question, spaces, {
        limit: 50, routes: { ...opts.routes, uses: !!opts.experience, findings: false }, rerank: opts.rerank, ftsWeight: opts.ftsWeight,
        conversationId, experienceBefore: opts.experience ? c.asOf : undefined,
      });
      if (result.late.length) {
        skip(result.timeouts.length ? "timeout" : "partial", result.late);
        continue;
      }
      if (opts.experience && !result.usedHistory) {
        skip("history");
        continue;
      }
      const hits = await filterHits(app, { asOf: c.asOf }, result.hits);
      rows.push(await scoreCitations(app, c, hits, started, result.selection));
    } catch (e) {
      // Never expose provider messages or count an unavailable result as a miss.
      skip((e as Error)?.name === "SearchTimeout" ? "timeout" : "error");
    }
  }
  const n = rows.length || 1;
  const avg = (f: (r: RetrievalRow) => number) => Math.round((rows.reduce((s, r) => s + f(r), 0) / n) * 10000) / 10000;
  const routes = opts.routes ? Object.entries(opts.routes).filter(([, on]) => on === false).map(([k]) => `不用 ${k}`).join("、") : "";
  const mode = ["当前索引按原时点过滤", "原答引用", opts.experience ? "仅用原会话外的早期记录" : "不用使用记录", app.config.embeddings.provider === "none" ? "全文" : "全文 + 向量", routes, app.config.rerank.enabled && opts.rerank !== false ? `重排（前 ${app.config.rerank.top}）` : "不重排"].filter(Boolean).join(" · ");
  return {
    mode, total: cases.length, cases: rows.length, skipped, withoutEvidence: skipped.filter(s => s.reason === "evidence").length,
    empty: rows.filter(r => !r.hits).length, strictRecall10: avg(r => r.strict10 / r.gold), complete10: rows.filter(r => r.strict10 === r.gold).length,
    p95Ms: Math.round(rows.map(r => r.ms).sort((a, b) => a - b)[Math.ceil(rows.length * 0.95) - 1] ?? 0),
    ndcg10: avg((r) => r.ndcg10), recall10: avg((r) => r.found10 / r.gold), recall50: avg((r) => r.found50 / r.gold), mrr10: avg((r) => (r.firstAt ? 1 / r.firstAt : 0)),
    avgMs: Math.round(rows.reduce((s, r) => s + r.ms, 0) / n),
    rows: rows.map((r) => ({ ...r, ndcg10: Math.round(r.ndcg10 * 10000) / 10000, ms: Math.round(r.ms) })),
  };
}


async function scoreCitations(app: App, c: EvalCase, hits: Hit[], started: number, selection?: Selection): Promise<RetrievalRow> {
  const gold = c.materials.gold;
  const ms = performance.now() - started;
  const seen = new Set<string>();
  const strict = new Map<string, number>();
  // 收题后重复材料可能被合并。两边用同一批别名，漏项仍显示当时冻结的标题。
  const ids = gold.sources.map(s => s.id);
  if (ids.length) for (const h of hits) if (h.sourceId) ids.push(h.sourceId);
  const aliases = ids.length ? await aliasTargets(app, [...new Set(ids)]) : undefined;
  const canonical = (id: string) => aliases?.get(id) ?? id;
  const sources = new Map<string, typeof gold.sources[number]>();
  for (const source of gold.sources) {
    const id = canonical(source.id);
    const prior = sources.get(id);
    if (!prior) sources.set(id, source);
    else sources.set(id, { id: prior.id, ranges: prior.ranges.length && source.ranges.length ? [...prior.ranges, ...source.ranges] : [] });
  }
  const total = sources.size + gold.memories.length + gold.pages.length;
  const ranked: { key: string | null; grade: number }[] = hits.map((h, i) => {
    let key: string | null = null;
    let grade = 0;
    if (h.type === "memory" && gold.memories.includes(h.id)) [key, grade] = [`mem:${h.id}`, 2];
    else if (h.type === "page" && gold.pages.includes(h.id)) [key, grade] = [`page:${h.id}`, 2];
    else if (h.sourceId) {
      const id = canonical(h.sourceId);
      const g = sources.get(id);
      if (g) {
        const from = h.lineStart ?? 1;
        const to = h.lineEnd ?? from;
        key = `src:${id}`;
        grade = !g.ranges.length || g.ranges.some(([a, b]) => from <= b && to >= a) ? 2 : 1;
      }
    }
    // The first chunk still sets the historical grade. A later chunk may be the first actual evidence.
    if (key && grade === 2 && !h.later && !strict.has(key) &&
      (!h.sourceId || !sources.get(canonical(h.sourceId))?.ranges.length || h.lineStart !== undefined)) strict.set(key, i + 1);
    if (!key || seen.has(key)) return { key: null, grade: 0 };
    seen.add(key);
    return { key, grade };
  });
  const ideal = Array.from({ length: Math.min(10, total) }, () => 2);
  const keysIn = (k: number) => new Set(ranked.slice(0, k).flatMap((r) => (r.key ? [r.key] : [])));
  const top10 = keysIn(10);
  const top50 = keysIn(50);
  const first = ranked.slice(0, 10).findIndex((r) => r.key);
  const { pack } = loadFrozen(app, c.id);
  const missed = [
    ...[...sources].filter(([id]) => !top50.has(`src:${id}`)).map(([, s]) => pack.sources.get(s.id)?.title || pack.sources.get(s.id)?.uri || s.id),
    ...gold.pages.filter((p) => !top50.has(`page:${p}`)).map((p) => `页面 ${pack.pages.get(p)?.title ?? p}`),
    ...gold.memories.filter((m) => !top50.has(`mem:${m}`)).map((m) => `记忆：${truncate(pack.memories.get(m)?.content ?? m, 40)}`),
  ];
  const ranks = [...strict.values()];
  return {
    caseId: c.id, title: c.title, gold: total, found10: top10.size, found50: top50.size, ndcg10: dcg(ranked.slice(0, 10).map((r) => r.grade)) / (dcg(ideal) || 1),
    firstAt: first >= 0 ? first + 1 : null, missed, ms, selection, hits: hits.length, later: hits.some(h => h.later),
    strict10: ranks.filter(rank => rank <= 10).length, strict50: ranks.length, firstStrictAt: ranks[0] ?? null,
  };
}
