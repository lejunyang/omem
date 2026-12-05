import type { WebProvider } from "../types.ts";
import { WebError, webJson } from "../http.ts";

export const anysearch: WebProvider = {
  id: "anysearch", name: "AnySearch", capabilities: ["search"],
  supports: { since: false, domains: false, language: true, limit: 10 }, prices: { search: 0.003 },
  free: { description: "账号每天 1,000 次免费调用，UTC 00:00 重置；同账号多个 Key 共用额度", period: "day", requests: 1000 },
  docs: "https://anysearch.com/docs/api-endpoints/v1-search",
  async search(key, input) {
    const r = await webJson<{ code: number; data: { results: { title: string; url: string; snippet?: string; content?: string; published_at?: string }[] } }>(
      "https://api.anysearch.com/v1/search", { authorization: `Bearer ${key}` },
      { query: input.query, max_results: input.limit, ...(input.language ? { language: input.language } : {}) });
    if (r.code !== 0) throw new WebError(502, "AnySearch 返回业务错误");
    return r.data.results.map(x => ({ title: x.title, url: x.url, snippet: x.snippet ?? x.content ?? "", published: x.published_at, provider: "anysearch" }));
  },
};
