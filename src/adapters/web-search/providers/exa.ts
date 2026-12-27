import type { ResearchSource, WebProvider } from "../types.ts";
import { WebError, webJson } from "../http.ts";

type Result = { title: string; url: string; highlights?: string[]; text?: string; publishedDate?: string; author?: string };
export const exa: WebProvider = {
  id: "exa", name: "Exa", capabilities: ["search", "read", "research"],
  supports: { since: true, domains: true, language: false, limit: 100 }, prices: { search: 0.007, additionalResult: 0.001, read: 0.001, research: { quick: 0.025, standard: 0.1, deep: 0.5 } },
  free: { description: "每月 $10 credits，新账号另有 $10 奖励", period: "month", usd: 10 }, docs: "https://docs.exa.ai/reference/search",
  async search(key, input) {
    const r = await webJson<{ results: Result[] }>("https://api.exa.ai/search", { "x-api-key": key }, {
      query: input.query, type: "auto", numResults: input.limit, contents: { highlights: true },
      ...(input.since ? { startPublishedDate: input.since } : {}), ...(input.domains?.length ? { includeDomains: input.domains } : {}),
    });
    return r.results.map(x => ({ title: x.title, url: x.url, snippet: x.highlights?.join("\n") ?? "", published: x.publishedDate, provider: "exa", extra: { author: x.author } }));
  },
  async read(key, url) {
    const r = await webJson<{ results: Result[] }>("https://api.exa.ai/contents", { "x-api-key": key }, { urls: [url], text: true });
    const x = r.results[0];
    if (!x?.text) throw new WebError(502, "Exa 没有返回正文");
    return { title: x.title, url: x.url, text: x.text, provider: "exa" };
  },
  research: {
    domains: "preference",
    async start(key, input) {
      const r = await webJson<{ id: string }>("https://api.exa.ai/agent/runs", { "x-api-key": key }, {
        query: input.question, effort: { quick: "low", standard: "medium", deep: "high" }[input.depth],
        ...(input.domains?.length ? { systemPrompt: `优先使用这些域名的公开来源：${input.domains.join(", ")}` } : {}),
      });
      return r.id;
    },
    async poll(key, id) {
      const r = await webJson<{ status: string; output?: { text: string; grounding: { citations: ResearchSource[] }[] } }>(`https://api.exa.ai/agent/runs/${encodeURIComponent(id)}`, { "x-api-key": key });
      if (["failed", "cancelled"].includes(r.status)) return { status: "failed", error: "Exa 调研失败或取消" };
      if (r.status !== "completed") return { status: "pending" };
      return { status: "completed", text: r.output?.text ?? "", sources: (r.output?.grounding ?? []).flatMap(g => g?.citations ?? []) };
    },
  },
};
