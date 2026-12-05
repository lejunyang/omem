import type { WebProvider } from "../types.ts";
import { WebError, webJson } from "../http.ts";

export const tavily: WebProvider = {
  id: "tavily", name: "Tavily", capabilities: ["search", "read"],
  supports: { since: true, domains: true, language: false, limit: 20 }, prices: { search: 0.008, read: 0.008 },
  free: { description: "每月 1,000 credits；basic 搜索 1 credit，basic 抽取每 5 个成功 URL 1 credit", period: "month", requests: 1000 },
  docs: "https://docs.tavily.com/documentation/api-reference/endpoint/search",
  async search(key, input) {
    const r = await webJson<{ results: { title: string; url: string; content: string; published_date?: string; score?: number }[] }>(
      "https://api.tavily.com/search", { authorization: `Bearer ${key}` }, {
        query: input.query, search_depth: "basic", max_results: input.limit, topic: input.purpose === "news" ? "news" : "general",
        ...(input.since ? { start_date: input.since.slice(0, 10) } : {}), ...(input.domains?.length ? { include_domains: input.domains } : {}),
      });
    return r.results.map(x => ({ title: x.title, url: x.url, snippet: x.content, published: x.published_date, provider: "tavily", extra: { score: x.score } }));
  },
  async read(key, url) {
    const r = await webJson<{ results: { url: string; raw_content: string }[] }>("https://api.tavily.com/extract", { authorization: `Bearer ${key}` },
      { urls: [url], extract_depth: "basic", format: "markdown" });
    const x = r.results[0];
    if (!x?.raw_content) throw new WebError(502, "Tavily 抽取失败，没有返回正文");
    return { title: x.url, url: x.url, text: x.raw_content, provider: "tavily" };
  },
};
