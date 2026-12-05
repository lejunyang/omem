import type { WebProvider } from "../types.ts";
import { webJson } from "../http.ts";

export const brave: WebProvider = {
  id: "brave", name: "Brave", capabilities: ["search"],
  supports: { since: true, domains: true, language: true, limit: 20 }, prices: { search: 0.005 },
  free: { description: "每月 $5 credits，需绑定支付方式", period: "month", usd: 5 },
  docs: "https://api-dashboard.search.brave.com/app/documentation/web-search/query",
  async search(key, input) {
    const url = new URL("https://api.search.brave.com/res/v1/web/search");
    url.searchParams.set("q", input.domains?.length ? `${input.query} (${input.domains.map(d => `site:${d}`).join(" OR ")})` : input.query);
    url.searchParams.set("count", String(input.limit));
    if (input.since) url.searchParams.set("freshness", `${input.since.slice(0, 10)}to${new Date().toISOString().slice(0, 10)}`);
    if (input.language) url.searchParams.set("search_lang", input.language);
    const r = await webJson<{ web?: { results: { title: string; url: string; description: string; page_age?: string }[] } }>(url.toString(), { "X-Subscription-Token": key });
    return (r.web?.results ?? []).map(x => ({ title: x.title, url: x.url, snippet: x.description, published: x.page_age, provider: "brave" }));
  },
};
