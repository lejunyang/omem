import type { ResearchSource, WebProvider } from "../types.ts";
import { dayIso, WebError, webJson } from "../http.ts";

export const tavily: WebProvider = {
  id: "tavily", name: "Tavily", capabilities: ["search", "read", "research"],
  supports: { since: true, domains: true, language: false, limit: 20 }, prices: { search: 0.008, read: 0.008, research: { quick: 0.88, standard: 2, deep: 2 } },
  free: { description: "每月 1,000 credits；basic 搜索 1 credit，basic 抽取每 5 个成功 URL 1 credit", period: "month", credits: 1000, usdPerCredit: 0.008 },
  docs: "https://docs.tavily.com/documentation/api-reference/endpoint/search",
  async search(key, input) {
    const r = await webJson<{ results: { title: string; url: string; content: string; published_date?: string; score?: number }[] }>(
      "https://api.tavily.com/search", { authorization: `Bearer ${key}` }, {
        query: input.query, search_depth: "basic", max_results: input.limit, topic: input.purpose === "news" ? "news" : "general",
        ...(input.since ? { start_date: dayIso(input.since) } : {}), ...(input.domains?.length ? { include_domains: input.domains } : {}),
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
  research: {
    domains: "preference",
    async start(key, input) {
      const r = await webJson<{ request_id: string }>("https://api.tavily.com/research", { authorization: `Bearer ${key}` }, {
        input: input.question, model: input.depth === "quick" ? "mini" : "pro", stream: false, citation_format: "numbered",
        ...(input.domains?.length ? { include_domains: input.domains } : {}),
      });
      return r.request_id;
    },
    async poll(key, id) {
      const r = await webJson<{ status: string; content?: string; sources?: ResearchSource[] }>(`https://api.tavily.com/research/${encodeURIComponent(id)}`, { authorization: `Bearer ${key}` });
      if (r.status === "failed") return { status: "failed", error: "Tavily 调研失败" };
      if (r.status !== "completed") return { status: "pending" };
      return { status: "completed", text: r.content ?? "", sources: r.sources ?? [] };
    },
  },
};
