import Fastify from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { answerAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import type { ToolContext } from "../../../src/kernel/tools/context.ts";
import { createSpace, getSpace, setSpaceParent, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, OWNER } from "../../../src/core/users.ts";
import { HttpError } from "../../../src/core/util.ts";
import { linkSiteTool, registerSiteRoutes, resolveBrowserSite } from "../../../src/loops/mocks/sites.ts";
import { saveMockSet } from "../../../src/loops/mocks/store.ts";
import { testApp } from "../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const space = "shop";
const repo = "catalog";
const binding = { host: "app.example.test", pathPrefix: "/orders", environment: "staging" as const, repo };
const proposal = { ...binding, space, evidence: "订单页面标题和仓库中的路由一致。" };
const page = "https://app.example.test/orders/42?session=demo";
function toolContext(): ToolContext {
  return { app, actor: "agent", userId: OWNER, spaceId: space, spaces: [space, repo], writable: [space], tools: null, runId: null };
}

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: space, name: "示例商城" });
  await createSpace(app, { id: repo, name: "目录仓库", kind: "repo", rootPath: app.home, parentId: space });
  await createUser(app, { id: "reader", name: "用户" });
});
afterEach(() => app.db.close());

it("binds and removes normalized sites from the settings routes and scopes lookup to the viewer", async () => {
  const server = Fastify();
  server.setErrorHandler((err, _req, reply) => reply.code(err instanceof HttpError ? err.status : 500).send());
  registerSiteRoutes(server, app, req => String(req.headers.user ?? OWNER));
  try {
    const url = `/api/spaces/${space}/sites`;
    const lookup = "/api/browser/site?url=" + encodeURIComponent(page);
    const payload = { ...binding, host: "APP.Example.Test" };
    expect((await server.inject({ method: "POST", url, payload, headers: { user: "reader" } })).statusCode).toBe(403);
    expect((await server.inject({ method: "POST", url, payload: { host: "https://example.test" } })).statusCode).toBe(400);
    expect((await server.inject({ method: "POST", url, payload })).json()).toEqual([binding]);
    expect((await server.inject({ method: "POST", url, payload })).json()).toEqual([binding]);
    expect((await server.inject({ method: "POST", url, payload: { ...binding, environment: "prod" } })).statusCode).toBe(409);
    expect((await server.inject({ url: lookup })).json().matches).toEqual([{ ...binding, space, source: "settings" }]);
    expect((await server.inject({ url: lookup, headers: { user: "reader" } })).json().matches).toEqual([]);
    await addMember(app, space, "reader");
    expect(await resolveBrowserSite(app, "reader", page)).toEqual([{ ...binding, space, source: "settings" }]);
    expect(await resolveBrowserSite(app, OWNER, "https://app.example.test/orders-v2")).toEqual([]);
    expect((await server.inject({ url: "/api/browser/site?url=file:///demo" })).statusCode).toBe(400);
    const remove = { method: "DELETE" as const, url: url + "?host=app.example.test&pathPrefix=%2Forders" };
    expect((await server.inject({ ...remove, headers: { user: "reader" } })).statusCode).toBe(403);
    expect((await server.inject(remove)).json()).toEqual([]);
  } finally { await server.close(); }
});

it("uses the most specific Mock rule, returns tied spaces and prefers explicit settings", async () => {
  const other = await createSpace(app, { id: "orders", name: "订单" });
  const content = { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] };
  const save = (id: string, sites: { host: string; pathPrefix?: string }[], repoId: string | null = null) =>
    saveMockSet(app, { name: "列表", sites, repo: repoId, content }, { space: id, baseRevision: 0, user: OWNER, note: "测试" });
  await expect(() => save(other.id, [{ host: binding.host }], repo)).rejects.toThrow("这个空间的仓库");
  await save(space, [{ host: "*.example.test" }, { host: binding.host, pathPrefix: "/other" }]);
  await save(other.id, [{ host: binding.host, pathPrefix: "/orders" }]);
  expect(await resolveBrowserSite(app, OWNER, page)).toEqual([{ space: other.id, repo: null, source: "mock", host: binding.host, pathPrefix: "/orders" }]);
  await save(space, [{ host: binding.host, pathPrefix: "/orders" }], repo);
  expect((await resolveBrowserSite(app, OWNER, page)).map(m => m.space).sort()).toEqual([other.id, space]);
  await addMember(app, space, "reader");
  expect((await resolveBrowserSite(app, "reader", page)).map(m => m.repo)).toEqual([repo]);
  expect(await resolveBrowserSite(app, OWNER, "https://example.test/")).toEqual([]);
  await updateSpace(app, space, { settings: { sites: [{ host: "*.example.test" }, binding] } });
  expect(await resolveBrowserSite(app, OWNER, page)).toEqual([{ ...binding, space, source: "settings" }]);
});

it("excludes temporary worktree spaces from both sources of site matches", async () => {
  const worktree = await createSpace(app, { id: "review", name: "临时工作区", kind: "worktree" });
  const site = { host: binding.host };
  await updateSpace(app, worktree.id, { settings: { sites: [site] } });
  await saveMockSet(app, {
    name: "临时场景", sites: [site], repo: null,
    content: { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] },
  }, { space: worktree.id, baseRevision: 0, user: OWNER, note: "测试" });
  expect(await resolveBrowserSite(app, OWNER, page)).toEqual([]);
});

it("only the owner can confirm the exact proposal and repeated calls reuse the pending ask", async () => {
  const ctx = toolContext();
  await expect(() => linkSiteTool.handler({ ...ctx, userId: "reader" }, proposal)).rejects.toThrow();
  await expect(() => linkSiteTool.handler({ ...ctx, writable: [repo] }, proposal)).rejects.toThrow();
  await expect(() => linkSiteTool.handler({ ...ctx, spaces: [space] }, proposal)).rejects.toThrow();
  const pending = () => listAsks(app, { status: "pending", userId: OWNER });
  await linkSiteTool.handler(ctx, proposal);
  await linkSiteTool.handler(ctx, proposal);
  expect(await pending()).toHaveLength(1);
  const { id, question } = (await pending())[0];
  for (const s of [binding.host + binding.pathPrefix, "示例商城", "目录仓库", "预发", proposal.evidence]) expect(question).toContain(s);
  expect(await resolveBrowserSite(app, OWNER, page)).toEqual([]);
  await expect(answerAsk(app, id, { by: "reader", approved: true })).rejects.toThrow();
  await answerAsk(app, id, { by: OWNER, approved: false });
  expect(await resolveBrowserSite(app, OWNER, page)).toEqual([]);
  await linkSiteTool.handler(ctx, proposal);
  await answerAsk(app, (await pending())[0].id, { by: OWNER, approved: true });
  expect((await getSpace(app, space)).settings.sites).toEqual([binding]);
  expect(await linkSiteTool.handler(ctx, proposal)).toBe("这个站点已绑定。");
  expect(await pending()).toHaveLength(0);
});

it("rechecks repository ownership on approval and validates settings written through the general space editor", async () => {
  await linkSiteTool.handler(toolContext(), proposal);
  const ask = (await listAsks(app, { status: "pending" }))[0];
  await setSpaceParent(app, repo, null);
  await expect(answerAsk(app, ask.id, { by: OWNER, approved: true })).rejects.toThrow("这个空间的仓库");
  await expect(() => updateSpace(app, space, { settings: { sites: [binding] } })).rejects.toThrow("这个空间的仓库");
  await expect(() => updateSpace(app, space, { settings: { sites: [{ host: "*.invalid/test" }] } })).rejects.toThrow("站点设置");
  expect((await getSpace(app, space)).settings.sites).toBeUndefined();
});
