import type { WebProvider } from "../types.ts";
import { webJson } from "../http.ts";

export const serper: WebProvider = {
  id: "serper", name: "Serper", capabilities: ["search"],
  supports: { since: true, domains: true, language: true, limit: 100 }, prices: { search: 0.001 },
  free: { description: "新账号一次性 2,500 queries", period: "once", requests: 2500 }, docs: "https://serper.dev",
  async search(key, input) {
    const r = await webJson<{ organic?: { title: string; link: string; snippet?: string; date?: string }[] }>(
      "https://google.serper.dev/search", { "X-API-KEY": key }, {
        q: input.domains?.length ? `${input.query} (${input.domains.map(d => `site:${d}`).join(" OR ")})` : input.query,
        num: input.limit, ...(input.language ? { hl: input.language } : {}),
        ...(input.since ? { tbs: `cdr:1,cd_min:${input.since.slice(0, 10)},cd_max:${new Date().toISOString().slice(0, 10)}` } : {}),
      });
    return (r.organic ?? []).map(x => ({ title: x.title, url: x.link, snippet: x.snippet ?? "", published: x.date, provider: "serper" }));
  },
};
