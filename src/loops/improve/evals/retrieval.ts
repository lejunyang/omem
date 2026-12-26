import type { App } from "../../../core/app.ts";
import { scopeFor } from "../../../core/users.ts";
import { truncate } from "../../../core/util.ts";
import { filterHits } from "../replay-view.ts";
import { search, type SearchOptions } from "../../../context/search/search.ts";
import { aliasTargets } from "../../../context/sources/links/duplicates.ts";
import { loadFrozen, resolveSet } from "./cases.ts";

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
};
export type RetrievalRow = { caseId: string; title: string; gold: number; found10: number; found50: number; ndcg10: number; firstAt: number | null; missed: string[]; ms: number };
export type RetrievalReport = { mode: string; cases: number; withoutEvidence: number; ndcg10: number; recall10: number; recall50: number; mrr10: number; avgMs: number; rows: RetrievalRow[] };

const dcg = (grades: number[]) => grades.reduce((s, g, i) => s + (2 ** g - 1) / Math.log2(i + 2), 0);

export async function evalRetrieval(app: App, opts: RetrievalOptions): Promise<RetrievalReport> {
  const { userId } = opts;
  const cases = await resolveSet(app, opts.caseIds?.length ? opts.caseIds : opts.set ?? "default", userId);
  const rows: RetrievalRow[] = [];
  let withoutEvidence = 0;
  const spaces = await scopeFor(app, userId, null) ?? undefined;
  for (const c of cases) {
    const gold = c.materials.gold;
    if (!gold.sources.length && !gold.memories.length && !gold.pages.length) {
      withoutEvidence++;
      continue;
    }
    const started = performance.now();
    const found = await search(app, c.question.slice(0, 500), { spaces, userId, limit: 50, record: false, countNotes: false, ...(opts.rerank === false ? { rerank: false } : {}), ...(opts.routes ? { routes: opts.routes } : {}), ...(opts.ftsWeight !== undefined ? { ftsWeight: opts.ftsWeight } : {}) }).catch(() => []);
    const hits = await filterHits(app, { asOf: c.asOf }, found);
    const ms = performance.now() - started;
    const seen = new Set<string>();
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
    const ranked: { key: string | null; grade: number }[] = hits.map((h) => {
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
    rows.push({ caseId: c.id, title: c.title, gold: total, found10: top10.size, found50: top50.size, ndcg10: dcg(ranked.slice(0, 10).map((r) => r.grade)) / (dcg(ideal) || 1), firstAt: first >= 0 ? first + 1 : null, missed, ms });
  }
  const n = rows.length || 1;
  const avg = (f: (r: RetrievalRow) => number) => Math.round((rows.reduce((s, r) => s + f(r), 0) / n) * 10000) / 10000;
  const routes = opts.routes ? Object.entries(opts.routes).filter(([, on]) => on === false).map(([k]) => `不用 ${k}`).join("、") : "";
  const mode = [app.config.embeddings.provider === "none" ? "全文" : "全文 + 向量", routes, app.config.rerank.enabled && opts.rerank !== false ? `重排（前 ${app.config.rerank.top}）` : "不重排"].filter(Boolean).join(" · ");
  return {
    mode, cases: rows.length, withoutEvidence,
    ndcg10: avg((r) => r.ndcg10), recall10: avg((r) => r.found10 / r.gold), recall50: avg((r) => r.found50 / r.gold), mrr10: avg((r) => (r.firstAt ? 1 / r.firstAt : 0)),
    avgMs: Math.round(rows.reduce((s, r) => s + r.ms, 0) / n),
    rows: rows.map((r) => ({ ...r, ndcg10: Math.round(r.ndcg10 * 10000) / 10000, ms: Math.round(r.ms) })),
  };
}
