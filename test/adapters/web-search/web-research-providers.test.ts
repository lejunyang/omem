import { afterEach, describe, expect, it, vi } from "vitest";
import { providers } from "../../../src/adapters/web-search/providers/index.ts";
import { setWebFetchForTests } from "../../../src/adapters/web-search/http.ts";
const ids = ["parallel", "tavily", "exa", "gemini"];
afterEach(() => setWebFetchForTests(null));

describe("research API contracts", () => {
  it.each(ids)("%s starts asynchronously with the documented payload and auth", async id => {
    const f = vi.fn(async () => Response.json({ id: "remote-1", run_id: "remote-1", request_id: "remote-1" }, { status: 202 })); setWebFetchForTests(f);
    const p = providers.find(p => p.id === id)!;
    expect(await p.research!.start("fake-key", { question: "Compare databases", depth: "deep", ...(p.research!.domains !== "none" ? { domains: ["example.com"] } : {}) })).toBe("remote-1");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]; const body = JSON.parse(String(init.body)); const headers = new Headers(init.headers);
    expect(init.method).toBe("POST");
    if (id === "parallel") { expect(url).toBe("https://api.parallel.ai/v1/tasks/runs"); expect(headers.get("x-api-key")).toBe("fake-key"); expect(body).toEqual({ input: "Compare databases", processor: "ultra", task_spec: { output_schema: { type: "text" } }, source_policy: { include_domains: ["example.com"] } }); }
    if (id === "tavily") { expect(url).toBe("https://api.tavily.com/research"); expect(headers.get("authorization")).toBe("Bearer fake-key"); expect(body).toMatchObject({ input: "Compare databases", model: "pro", stream: false, include_domains: ["example.com"] }); }
    if (id === "exa") { expect(url).toBe("https://api.exa.ai/agent/runs"); expect(headers.get("x-api-key")).toBe("fake-key"); expect(body).toMatchObject({ query: "Compare databases", effort: "high", systemPrompt: expect.stringContaining("example.com") }); }
    if (id === "gemini") { expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions"); expect(headers.get("x-goog-api-key")).toBe("fake-key"); expect(headers.get("Api-Revision")).toBe("2026-05-20"); expect(body).toEqual({ input: "Compare databases", agent: "deep-research-preview-04-2026", background: true }); }
  });
  it.each(ids)("%s polls pending, completion, failure and HTTP errors", async id => {
    const p = providers.find(p => p.id === id)!;
    const seen: string[] = [];
    setWebFetchForTests(async url => { seen.push(String(url)); return Response.json({ status: "running", is_active: true }); });
    expect(await p.research!.poll("key", "remote/1")).toEqual({ status: "pending" }); expect(seen[0]).toContain("remote%2F1");
    setWebFetchForTests(async url => Response.json(String(url).endsWith("/result") ? { output: { type: "text", content: "Report", basis: [{ citations: [{ url: "https://example.com", title: "Source" }] }] } } : {
      status: "completed", is_active: false, content: "Report", sources: [{ title: "Source", url: "https://example.com" }],
      output: { text: "Report", grounding: [{ citations: [{ url: "https://example.com", title: "Source" }] }] },
      steps: [{ content: [{ type: "text", text: "Report" }] }],
    }));
    expect(await p.research!.poll("key", "remote-1")).toMatchObject({ status: "completed", text: "Report" });
    setWebFetchForTests(async () => Response.json({ status: "failed", is_active: false }));
    expect(await p.research!.poll("key", "remote-1")).toMatchObject({ status: "failed" });
    for (const status of [401, 429]) {
      setWebFetchForTests(async () => new Response("fake-key", { status }));
      await expect(p.research!.start("key", { question: "q", depth: "standard" })).rejects.toMatchObject({ message: `提供方返回 HTTP ${status}`, fallback: status === 429 });
      await expect(p.research!.poll("key", "remote-1")).rejects.toThrow(String(status));
    }
  });
});
