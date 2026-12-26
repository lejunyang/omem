import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { callTool, issueToolToken, toolContextForToken, toolList } from "../../../src/agents/tools.ts";
import { setAuthFetchForTests } from "../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../src/kernel/identity/vault.ts";
import { one } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { syncWatches } from "../../../src/kernel/modules/plugins/catalog/platforms.ts";
import { describePlugin, getPlugin, loadPlugins, trustPlugin, untrustPlugin } from "../../../src/kernel/modules/plugins/registry.ts";
import { testApp } from "../../helpers.ts";

/**
 * A plugin's code in its own process (docs/v2/plugins.md, “隔离运行”): its tools and platform readers
 * work through omem, as the person of the call; it cannot read omem's secrets or start programs.
 */
describe("isolated plugins", async () => {
  const app = await testApp();
  const seen: { url: string; auth: string | null }[] = [];
  setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    if (String(url).includes("/v1/files/")) return new Response(JSON.stringify({ name: "设计稿", lastModified: "2026-11-07T00:00:00Z", document: { id: "0", name: "d", type: "DOCUMENT", children: [] } }));
    return new Response(JSON.stringify({ name: "小安在示例平台" }));
  }) as typeof fetch);
  afterAll(async () => {
    setAuthFetchForTests(null);
    await untrustPlugin(app, "probe2");
  });
  await loadPlugins(app);
  const dir = join(app.home, "plugins", "probe2");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.yaml"), "id: probe2\nname: 探针\nconnectors: [{ provider: connect-github }]\npermissions: { retriever: true, reranker: true, reviewProvider: true, events: [item.status], write: true, platforms: [connect-probe] }\nsettings: [{ key: blocked, label: 黑名单, type: text }]\n");
  writeFileSync(
    join(dir, "server.mjs"),
    `import { readFileSync } from "node:fs";
export default function register(api) {
  api.retriever({ id: "lookup", label: "召回", async search(ctx, req) { return [{ type: "memory", id: ctx.userId + req.query }]; } });
  api.reranker({ id: "rank", label: "排序", async score(ctx, req) { return req.candidates.map(x => x.text.length); } });
  api.reviewProvider({ id: "reviews", label: "讨论", objectKind: "pr",
    async publish(ctx, req) {
      if (ctx.store || ctx.userId !== "owner" || !ctx.signal || ctx.idempotencyKey !== "test-key") throw Error("上下文不符");
      if (req.anchor.line === 2) throw Object.assign(Error("位置已变化"), { code: "REVIEW_ANCHOR_OUTDATED" });
      await (await ctx.connection("connect-github")).fetch("/user");
      return { id: "thread", url: "https://example.org/thread" };
    },
    async readThread(ctx) { return { state: ctx.idempotencyKey ? "invalid" : "open" }; },
    async resolve(ctx) { return { state: ctx.idempotencyKey === "test-key" ? "resolved" : "invalid" }; },
  });
  api.subscribe({ id: "updates", events: ["item.status"], async handle(ctx, event) {
    if (event.data.title !== "事项" || ctx.spaceId !== event.spaceId || ctx.store || !ctx.signal) throw Error("事件上下文不正确");
    const c = await ctx.connection("connect-github");
    await c.fetch("/user");
  } });
  const z = api.z;
  api.tool({ name: "probe2_secret", description: "读 omem 的密钥", schema: z.object({ path: z.string() }), handler: async (_ctx, a) => {
    try { return readFileSync(a.path, "utf8"); } catch (e) { return "拒绝：" + e.code; }
  } });
  api.tool({ name: "probe2_exec", description: "运行程序", schema: z.object({}), handler: async () => {
    try { (await import("node:child_process")).execSync("echo x"); return "运行了"; } catch (e) { return "拒绝：" + e.code; }
  } });
  api.tool({ name: "probe2_me", description: "以本人身份查平台", schema: z.object({ n: z.number() }), write: true, handler: async (ctx, a) => {
    await ctx.store.put("visits", "last", { n: a.n });
    const c = await ctx.connection("connect-github");
    const body = c ? await (await c.fetch("/user")).json() : null;
    const saved = await ctx.saveSource({ uri: "probe:note/" + a.n, title: "记一笔", text: "第 " + a.n + " 次" });
    return [ctx.userId, JSON.stringify(await ctx.store.get("visits", "last")), body?.name ?? "未连接", saved.created].join(" | ");
  } });
  api.tool({ name: "probe2_block", description: "把接口加进黑名单", schema: z.object({ v: z.string() }), write: true, handler: async (ctx, a) => {
    const saved = await ctx.saveSettings({ blocked: a.v });
    try { await ctx.saveSettings({ nope: 1 }); } catch (e) { return saved.blocked + " | " + ctx.settings().blocked + " | " + e.message; }
    return "没拒绝";
  } });
  api.platform({ provider: "connect-probe", readers: [{ kind: "file", label: "文件", id: "key", read: async (c, id) => {
    const f = await (await c.fetch("/v1/files/" + id)).json();
    return { title: f.name, text: "读到了 " + id };
  } }] });
}
`,
  );
  await loadPlugins(app, [{ dir: join(app.home, "plugins"), source: "data" }]);
  await createUser(app, { name: "小安", id: "ann" });
  const ctx = async (user: string) => (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: `personal-${user}`, spaces: null, tools: null, actor: "agent", userId: user })))!;
  // Exercise the IPC broker directly; external plugin tools are owner-only at the entry point.
  const call = async (user: string, name: string, args: Record<string, unknown>) => {
    try { return await toolList().find(t => t.name === name)!.handler(await ctx(user), args); }
    catch (e) { return String(e); }
  };

  it("runs trusted code in its own process by default", async () => {
    const d = await trustPlugin(app, "probe2");
    expect(d.runMode).toBe("isolated");
    expect(toolList().find((t) => t.name === "probe2_me")).toBeTruthy();
    expect((await describePlugin(getPlugin("probe2"))).permissions.platforms).toEqual(["connect-probe"]);
  });

  it("delivers facts to an isolated subscription with a narrow context", async () => {
    const { subscriptions } = await import("../../../src/kernel/modules/plugins/hooks/process-hooks.ts");
    const entry = subscriptions.get("probe2:updates")!;
    await storeConnection(app, { userId: "owner", provider: "connect-github", accountId: "sample", accountName: "示例", scopes: [], accessToken: "sample-owner", expiresIn: 3600 });
    const ctx = await entry.context(app, "owner", "example", AbortSignal.timeout(15000));
    await entry.def.handle(ctx, { v: 1, id: "e1", type: "item.status", at: new Date().toISOString(), entity: { kind: "item", id: "i1" },
      actor: { kind: "user" }, spaceId: "example", data: { title: "事项" } });
    expect(seen.at(-1)).toEqual({ url: "https://api.github.com/user", auth: "Bearer sample-owner" });
  });

  it("隔离进程代理召回与重排", async () => {
    const { retrievers, rerankers } = await import("../../../src/kernel/modules/plugins/hooks/process-hooks.ts");
    const lookup = retrievers.get("probe2:lookup")!;
    const ctx = await lookup.context(app, "ann", "example", AbortSignal.timeout(500));
    expect(await lookup.def.search(ctx, { query: "Q", spaces: ["example"], kinds: ["memory"], limit: 1 })).toEqual([{ type: "memory", id: "annQ" }]);
    expect(await rerankers.get("probe2:rank")!.def.score(ctx, { query: "Q", candidates: [{ id: "a", text: "abc" }] })).toEqual([3]);
  });

  it("代理评审的读写上下文、平台引用和锚点错误", async () => {
    const { reviewProviders } = await import("../../../src/kernel/modules/plugins/hooks/process-hooks.ts");
    const entry = reviewProviders.get("probe2:reviews")!;
    await storeConnection(app, { userId: "owner", provider: "connect-github", accountId: "sample", accountName: "示例", scopes: [], accessToken: "test-owner", expiresIn: 3600 });
    const ctx = await entry.context(app,"owner","example",AbortSignal.timeout(15000));
    const write = { ...ctx, idempotencyKey:"test-key" };
    const req = { objectKey:"pr", findingId:1, body:"说明", anchor:{path:"code.ts",line:1,side:"RIGHT" as const,head:"a".repeat(40)} };
    const ref = await entry.def.publish(write,req);
    expect(seen.at(-1)?.auth).toBe("Bearer test-owner");
    expect(await entry.def.readThread(ctx,ref)).toEqual({state:"open"});
    expect(await entry.def.resolve!(write,ref)).toEqual({state:"resolved"});
    await expect(entry.def.publish(write,{ ...req, anchor:{...req.anchor,line:2} })).rejects.toMatchObject({code:"REVIEW_ANCHOR_OUTDATED"});
  });

  it("cannot read omem's secrets or start programs", async () => {
    expect(await call("ann", "probe2_secret", { path: join(app.home, "secrets", "vault.key") })).toBe("拒绝：ERR_ACCESS_DENIED");
    expect(await call("ann", "probe2_secret", { path: join(app.home, "config.json") })).toBe("拒绝：ERR_ACCESS_DENIED");
    expect(await call("ann", "probe2_exec", {})).toBe("拒绝：ERR_ACCESS_DENIED");
    // Its arguments are checked by its own schema.
    expect(await call("ann", "probe2_me", { n: "x" })).toMatch(/n:/);
  });

  it("外部成员调用插件工具仍然由入口拒绝", async () => {
    expect((await callTool(await ctx("ann"),"probe2_me",{n:1})).text).toContain("仅限主人");
  });

  it("asks omem for the person's records, connection and sources, as the person of the call", async () => {
    expect(await call("ann", "probe2_me", { n: 1 })).toBe('ann | {"n":1} | 未连接 | true');
    await storeConnection(app, { userId: "ann", provider: "connect-github", accountId: "a", accountName: "小安", scopes: [], accessToken: "tok-ann", expiresIn: 3600 });
    expect(await call("ann", "probe2_me", { n: 2 })).toBe('ann | {"n":2} | 小安在示例平台 | true');
    // The token was added by omem; the plugin never had it.
    expect(seen.at(-1)).toEqual({ url: "https://api.github.com/user", auth: "Bearer tok-ann" });
    expect((await one<{ space_id: string }>(app.db, "select space_id from sources where uri = 'probe:note/2'"))?.space_id).toBe("personal-ann");
  });

  it("saves its own settings through omem, for the person of the call, checked against the manifest", async () => {
    // ctx.settings() is the snapshot taken when the call started; the saved values come back from saveSettings.
    expect(await call("owner", "probe2_block", { v: "Shop.UpdateOrder" })).toMatch(/^Shop\.UpdateOrder \| .*\| .*没有设置项 nope/);
    expect(await getPlugin("probe2").env.settings(app, "owner")).toEqual({ blocked: "Shop.UpdateOrder" });
    expect(await getPlugin("probe2").env.settings(app, "ann")).toEqual({ blocked: "" });
  });

  it("serves its platform readers to watches", async () => {
    await storeConnection(app, { userId: "ann", provider: "connect-probe", accountId: "a", accountName: "小安", scopes: [], accessToken: "tok-probe", expiresIn: 3600 });
    // connect-probe is not a real connector: register the provider the reader builds on.
    const { registerLoginProvider } = await import("../../../src/kernel/identity/connections/providers.ts");
    const undo = registerLoginProvider({ id: "connect-probe", label: "探针平台", channel: "probe", identity: false, unavailable: () => null, apiBase: "https://api.probe.test" });
    const { addWatch } = await import("../../../src/kernel/modules/plugins/catalog/platforms.ts");
    await addWatch(app, "ann", { provider: "connect-probe", kind: "file", target: "K9", spaceId: "personal-ann" });
    const r = await syncWatches(app, { force: true });
    expect(r.failed).toBe(0);
    expect((await one<{ text: string }>(app.db, "select text from sources where uri = 'probe:file/K9'"))?.text).toBe("读到了 K9");
    undo();
  });

  it("stops the process when trust is withdrawn", async () => {
    await untrustPlugin(app, "probe2");
    expect(toolList().find((t) => t.name === "probe2_me")).toBeUndefined();
    expect((await callTool(await ctx("ann"), "probe2_me", { n: 3 })).isError).toBe(true);
  });
});
