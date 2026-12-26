import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createSpace } from "../../../src/core/spaces.ts";
import { testApp } from "../../helpers.ts";
import { setWebFetchForTests, setWebResolverForTests } from "../../../src/adapters/web-search/http.ts";
import { setWebKey } from "../../../src/adapters/web-search/keys.ts";
import { webRead, webSearch, webSettings, webUsage } from "../../../src/adapters/web-search/service.ts";
import { registerWebRoutes } from "../../../src/adapters/web-search/routes.ts";
import { callTool, contextToolNames, revokeToolToken } from "../../../src/agents/tools.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { createRun, runEvents } from "../../../src/kernel/agent/run/runs.ts";
import { createUser, addMember } from "../../../src/core/users.ts";
import { run } from "../../../src/core/db.ts";
import { memberToolAccess } from "../../../src/kernel/identity/tools.ts";
import { ROUTE_RULES } from "../../../src/kernel/identity/routes.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function appWith(...ids: string[]) {
  const app = await testApp(); app.baseUrl = "http://127.0.0.1:4317"; apps.push(app); app.config.web.search.providers = ids.map(id => ({ id, enabled: true }));
  for (const id of ids) setWebKey(app.home, id, "fake-secret-key"); return app;
}
const exaResult = { results: [{ title: "Guide", url: "https://example.com", highlights: ["Summary"] }] };
beforeEach(() => setWebResolverForTests(async host => host.endsWith(".internal") ? ["10.0.0.5"] : ["93.184.215.14"]));
afterEach(() => { setWebFetchForTests(null); setWebResolverForTests(null); apps.splice(0).forEach(app => app.db.close()); });

describe("web selection and boundaries", () => {
  it("uses purpose order, falls back on 429, and reports the switch", async () => {
    const app = await appWith("anysearch", "exa"); app.config.web.search.order.code = ["anysearch", "exa"];
    const f = vi.fn(async url => String(url).includes("anysearch") ? new Response("rate", { status: 429 }) : Response.json(exaResult)); setWebFetchForTests(f);
    const id = (await createRun(app, { userId: "owner", kind: "agent", input: {}, title: "search" })).id;
    const result = await webSearch(app, { query: "docs", purpose: "code", limit: 1, runId: id });
    expect(result.provider).toBe("exa"); expect(result.note).toMatch(/已换提供方/); expect(f).toHaveBeenCalledTimes(2);
    expect(await webUsage(app, "anysearch")).toMatchObject({ month: 1, lastError: { message: "提供方返回 HTTP 429" } });
    expect((await runEvents(app, id)).filter(e => e.type === "web")).toHaveLength(1);
  });
  it("switches on network failures without logging fetch messages", async () => {
    const app = await appWith("anysearch", "jina", "exa");
    setWebFetchForTests(async url => { if (String(url).includes("anysearch")) throw new Error("fake-secret-key"); return Response.json(exaResult); });
    expect((await webSearch(app, { query: "docs", limit: 1 })).provider).toBe("exa");
    setWebFetchForTests(async url => String(url).includes("jina") ? new Response(new ReadableStream({
      start(controller) { controller.error(new Error("fake-secret-key")); },
    })) : Response.json({ results: [{ title: "Guide", url: "https://example.com", text: "Body" }] }));
    const read = await webRead(app, { url: "https://example.com" });
    expect(read).toMatchObject({ provider: "exa", text: "Body", note: expect.stringContaining("Jina") });
    expect(read.note).not.toContain("fake-secret-key");
    expect(JSON.stringify(await webSettings(app))).not.toContain("fake-secret-key");
  });
  it("explicit provider never switches; authentication errors do not switch", async () => {
    const app = await appWith("anysearch", "exa"); const f = vi.fn(async () => new Response("bad", { status: 429 })); setWebFetchForTests(f);
    await expect(webSearch(app, { query: "docs", provider: "anysearch", limit: 1 })).rejects.toThrow("429"); expect(f).toHaveBeenCalledTimes(1);
    f.mockImplementation(async () => new Response("bad", { status: 401 }));
    await expect(webSearch(app, { query: "docs", limit: 1 })).rejects.toThrow("401"); expect(f).toHaveBeenCalledTimes(2);
  });
  it("skips exceeded caps and honors monthly cap under concurrent calls", async () => {
    const app = await appWith("anysearch", "exa"); app.config.web.search.providers[0].dailyCap = 0;
    const f = vi.fn(async () => Response.json(exaResult)); setWebFetchForTests(f);
    expect((await webSearch(app, { query: "docs", limit: 1 })).provider).toBe("exa"); expect(f).toHaveBeenCalledTimes(1);
    app.config.web.search.providers[1].monthlyCap = 2;
    const outcomes = await Promise.allSettled([webSearch(app, { query: "docs", limit: 1 }), webSearch(app, { query: "docs", limit: 1 })]);
    expect(outcomes.map(x => x.status).sort()).toEqual(["fulfilled", "rejected"]); expect((await webUsage(app, "exa")).month).toBe(2);
  });
  it("blocks terms before sending and skips unsupported filters", async () => {
    const app = await appWith("anysearch", "exa"); const f = vi.fn(async () => Response.json(exaResult)); setWebFetchForTests(f);
    app.config.web.search.blockTerms = ["project-secret"];
    await expect(webSearch(app, { query: "PROJECT-SECRET docs", limit: 1 })).rejects.toThrow("通用说法"); expect(f).not.toHaveBeenCalled();
    expect((await webSearch(app, { query: "docs", since: "2026-12-01T00:00:00Z", limit: 1 })).provider).toBe("exa");
    await expect(webSearch(app, { query: "docs", provider: "anysearch", since: "2026-12-01T00:00:00Z", limit: 1 })).rejects.toThrow("过滤参数");
  });
  it("uses host HTML extraction without ingesting, and marks truncation", async () => {
    const app = await appWith(); const f = vi.fn(async () => new Response('<title>Guide</title><nav>navigation</nav><h1>Guide</h1><p>'+"x".repeat(70000)+"</p>", { headers: { "content-type": "text/html" } })); setWebFetchForTests(f);
    expect(await webRead(app, { url: "https://example.com" })).toMatchObject({ title: "Guide", provider: "host", truncated: true, text: expect.not.stringContaining("navigation") });
    expect((await webRead(app, { url: "https://example.com" })).text.length).toBe(60000);
    await expect(webRead(app, { url: "file:///etc/passwd" })).rejects.toThrow("HTTP(S)");
  });
  it("host reader refuses this machine, the LAN and redirects into them", async () => {
    const app = await appWith(); const f = vi.fn(async (url: string | URL | Request) => String(url).startsWith("https://example.com/hop")
      ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } })
      : new Response("<title>Ok</title><p>public</p>", { headers: { "content-type": "text/html" } })); setWebFetchForTests(f);
    for (const url of ["http://127.0.0.1:4317/api/settings", "http://[::1]/", "http://wiki.internal/page"])
      await expect(webRead(app, { url })).rejects.toThrow("公网地址");
    expect(f).not.toHaveBeenCalled();
    await expect(webRead(app, { url: "https://example.com/hop" })).rejects.toThrow("公网地址");
    expect(f).toHaveBeenCalledTimes(1);
    f.mockImplementationOnce(async () => new Response(null, { status: 301, headers: { location: "/final" } }));
    expect(await webRead(app, { url: "https://example.com/start" })).toMatchObject({ title: "Ok", provider: "host" });
    expect(String(f.mock.calls.at(-1)![0])).toBe("https://example.com/final");
  });
  it("hides disabled search and denies guest/gatekeeper including direct calls", async () => {
    const app = await appWith(); const ctx = { userId: "owner", app, spaceId: "personal", spaces: null, runId: null, tools: null, actor: "agent" as const };
    expect((await contextToolNames(ctx)).has("web_search")).toBe(false); expect((await contextToolNames(ctx)).has("web_read")).toBe(true);
    for (const role of ["guest", "gatekeeper"] as const) {
      expect((await contextToolNames({ ...ctx, role })).has("web_read")).toBe(false);
      expect((await callTool({ ...ctx, role }, "web_read", { url: "https://example.com" })).isError).toBe(true);
      const prep = await prepareRun(app, { actor: { role }, spaceId: "personal", runId: null, addTools: ["web_search", "web_read"] });
      expect(prep.tools.has("web_read")).toBe(false); await revokeToolToken(prep.token);
    }
  });
  it("checks members' off/search/all at the shared permission entry", async () => {
    const app = await appWith("exa"); await createUser(app, { id: "member-a", name: "User A", role: "member" }); await createSpace(app, { id: "project-a", name: "Project A", kind: "project" }); await addMember(app, "project-a", "member-a", "editor");
    for (const value of ["off", "search", "all"] as const) {
      app.config.web.search.members = value;
      for (const name of ["web_search", "web_read"]) expect("deniedCapability" in await (await memberToolAccess(app, "member-a"))(name)).toBe(value === "off");
    }
  });
  it("settings expose key hints, usage and quota; settings mutations are owner routes", async () => {
    const app = await appWith("exa"); const api = Fastify(); registerWebRoutes(api, app, () => "owner");
    const r = await api.inject({ method: "PUT", url: "/api/web/providers/exa/key", payload: { key: "secret-for-search" } }); expect(r.statusCode).toBe(200);
    expect(JSON.stringify(await webSettings(app))).not.toContain("secret-for-search");
    expect(readFileSync(join(app.home, "secrets", "web-keys.json"), "utf8")).toContain("secret-for-search");
    expect((await api.inject({ method: "PUT", url: "/api/web/settings", payload: { providers: [{ id: "exa", enabled: true }], members: "all" } })).statusCode).toBe(200);
    for (const route of ["GET /api/web/settings", "PUT /api/web/settings", "PUT /api/web/providers/:id/key", "POST /api/web/providers/:id/test"]) expect(ROUTE_RULES[route]).toBe("owner");
    await run(app.db, "insert into web_usage(provider,date,calls,estimated_usd) values(?,?,?,?)", "exa", new Date().toISOString().slice(0,10), 2, 0.01);
    expect((await webSettings(app)).providers.find(p => p.id === "exa")!.usage.month).toBe(2); await api.close();
  });
});
