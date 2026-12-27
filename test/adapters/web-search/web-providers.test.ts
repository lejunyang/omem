import { afterEach, describe, expect, it, vi } from "vitest";
import { providers } from "../../../src/adapters/web-search/providers/index.ts";
import { setWebFetchForTests } from "../../../src/adapters/web-search/http.ts";

const fixtures: Record<string, unknown> = {
  anysearch: { code: 0, data: { results: [{ title: "Guide", url: "https://example.com", snippet: "Summary", published_at: "2026-12-01" }] } },
  exa: { results: [{ title: "Guide", url: "https://example.com", highlights: ["Summary"], publishedDate: "2026-12-01" }] },
  tavily: { results: [{ title: "Guide", url: "https://example.com", content: "Summary", published_date: "2026-12-01" }] },
  brave: { web: { results: [{ title: "Guide", url: "https://example.com", description: "Summary", page_age: "2026-12-01" }] } },
  serper: { organic: [{ title: "Guide", link: "https://example.com", snippet: "Summary", date: "2026-12-01" }] },
};
const urls: Record<string, string> = { anysearch: "https://api.anysearch.com/v1/search", exa: "https://api.exa.ai/search", tavily: "https://api.tavily.com/search", brave: "https://api.search.brave.com/res/v1/web/search", serper: "https://google.serper.dev/search" };
const headers: Record<string, string> = { anysearch: "authorization", exa: "x-api-key", tavily: "authorization", brave: "X-Subscription-Token", serper: "X-API-KEY" };
afterEach(() => setWebFetchForTests(null));

describe("web provider contracts", () => {
  it.each(providers.filter(p => p.search).map(p => p.id))("%s maps the documented request and response", async id => {
    const fetcher = vi.fn(async () => Response.json(fixtures[id])); setWebFetchForTests(fetcher);
    const p = providers.find(p => p.id === id)!;
    const input = { query: "docs", limit: 3, ...(p.supports.since ? { since: "2026-12-01T00:00:00Z" } : {}),
      ...(p.supports.domains ? { domains: ["example.com"] } : {}), ...(p.supports.language ? { language: "en" } : {}) };
    expect(await p.search!("test-key", input)).toEqual([expect.objectContaining({ title: "Guide", url: "https://example.com", snippet: "Summary", published: "2026-12-01", provider: id })]);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url.split("?")[0]).toBe(urls[id]);
    expect(new Headers(init.headers).get(headers[id])).toBe(["anysearch", "tavily"].includes(id) ? "Bearer test-key" : "test-key");
    if (id === "brave") {
      const params = new URL(url).searchParams;
      expect(params.get("count")).toBe("3"); expect(params.get("q")).toContain("site:example.com");
      expect(params.get("search_lang")).toBe("en"); expect(params.get("freshness")).toMatch(/^2026-12-01to/);
    } else {
      expect(init.method).toBe("POST"); const body = JSON.parse(String(init.body));
      if (id === "anysearch") expect(body).toEqual({ query: "docs", max_results: 3, language: "en" });
      if (id === "exa") expect(body).toMatchObject({ query: "docs", numResults: 3, startPublishedDate: input.since, includeDomains: ["example.com"], contents: { highlights: true } });
      if (id === "tavily") expect(body).toMatchObject({ query: "docs", max_results: 3, start_date: "2026-12-01", include_domains: ["example.com"], search_depth: "basic" });
      if (id === "serper") expect(body).toMatchObject({ q: "docs (site:example.com)", num: 3, hl: "en", tbs: expect.stringMatching(/^cdr:1,cd_min:2026-12-01,cd_max:/) });
    }
  });
  it.each(providers.filter(p => p.search || p.read).map(p => p.id))("%s handles authentication and 429 without leaking response bodies", async id => {
    const p = providers.find(p => p.id === id)!;
    for (const code of [401, 429, 402, 503]) {
      setWebFetchForTests(vi.fn(async () => new Response("secret-echo", { status: code })));
      const call = () => p.search ? p.search("test-key", { query: "docs", limit: 1 }) : p.read!("test-key", "https://example.com");
      await expect(call()).rejects.toMatchObject({ message: `提供方返回 HTTP ${code}`, fallback: code !== 401 });
    }
  });
  it("keeps HTTP status and fallback decisions when the response stream also fails", async () => {
    for (const id of ["exa", "jina"]) {
      const p = providers.find(p => p.id === id)!;
      for (const status of [200, 401, 429]) {
        setWebFetchForTests(async () => new Response(new ReadableStream({
          start(controller) { controller.error(new Error("private transport details")); },
        }), { status }));
        await expect(p.read!("test-key", "https://example.com")).rejects.toMatchObject({
          message: status === 200 ? "网络连接失败或请求超时" : `提供方返回 HTTP ${status}`,
          fallback: status !== 401,
        });
      }
    }
  });
  it("reads through Contents, Extract and Jina Markdown", async () => {
    for (const id of ["exa", "tavily", "jina"]) {
      const fetcher = vi.fn(async () => id === "jina" ? new Response("# Body") : Response.json({ results: [{ title: "Guide", url: "https://example.com", text: "# Body", raw_content: "# Body" }] }));
      setWebFetchForTests(fetcher); const p = providers.find(p => p.id === id)!;
      expect(await p.read!("test-key", "https://example.com")).toMatchObject({ text: "# Body", provider: id });
      const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
      if (id === "exa") { expect(url).toBe("https://api.exa.ai/contents"); expect(JSON.parse(String(init.body))).toMatchObject({ urls: ["https://example.com"], text: true }); }
      if (id === "tavily") { expect(url).toBe("https://api.tavily.com/extract"); expect(JSON.parse(String(init.body))).toMatchObject({ urls: ["https://example.com"], format: "markdown", extract_depth: "basic" }); }
      if (id === "jina") { expect(url).toBe("https://r.jina.ai/https://example.com"); expect(new Headers(init.headers).get("X-Return-Format")).toBe("markdown"); }
    }
  });
  it("recognizes successful HTTP responses with provider errors", async () => {
    setWebFetchForTests(async () => Response.json({ code: 3 }));
    await expect(providers[0].search!("key", { query: "docs", limit: 1 })).rejects.toThrow("业务错误");
    for (const id of ["exa", "tavily"]) {
      setWebFetchForTests(async () => Response.json({ results: [] }));
      await expect(providers.find(p => p.id === id)!.read!("key", "https://example.com")).rejects.toThrow("正文");
    }
  });
});
