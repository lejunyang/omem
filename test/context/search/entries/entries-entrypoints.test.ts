import Fastify from "fastify";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { HttpError } from "../../../../src/core/util.ts";
import { personalSpaceId } from "../../../../src/core/users.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { hitFilter, setVisibility, visibleHits } from "../../../../src/kernel/identity/visibility.ts";
import { spacesWithCapability } from "../../../../src/kernel/identity/capabilities.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { revokeEntry } from "../../../../src/context/sources/shared/access.ts";
import { readsOf } from "../../../../src/context/sources/findings.ts";
import { search } from "../../../../src/context/search/search.ts";
import { registerSearchRoutes } from "../../../../src/app/http/search.ts";
import { sourceCommands } from "../../../../src/app/cli/sources.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { entriesFixture, done, type App } from "./entries-fixture.ts";

/**
 * The entry points that show share entries (docs/v2/restructure/proposals.md §2.5 “检索入口”, P14a): the web
 * search, the agent's `search` and `read_source`, and `/search` in a chat. Each passes only the signed-in person
 * and their range; search works the entries out for that person. Nothing in a request, a tool's arguments or a
 * chat names an entry or opens one, and the original's own space is never read through them.
 */
const apps: App[] = [];
afterEach(() => { vi.restoreAllMocks(); apps.splice(0).forEach(done); });
afterEach(() => new Promise<void>(r => setImmediate(r)));
const setup = async () => { const f = await entriesFixture(); apps.push(f.app); return f; };

/** The web route as the server mounts it, with the signed-in person taken from a header. */
async function web(app: App) {
  const server = Fastify();
  server.addHook("onRequest", async req => { (req as { userId?: string }).userId = String(req.headers["x-user"]); });
  server.setErrorHandler((error: Error, _req, reply) => { reply.status(error instanceof HttpError ? error.status : 500).send({ error: error.message }); });
  registerSearchRoutes(server, app);
  const get = async (user: string, query: string) => {
    const res = await server.inject({ method: "GET", url: `/api/search?${query}`, headers: { "x-user": user } });
    expect(res.statusCode).toBe(200);
    return res.json() as { hits: { sourceId?: string; spaceId: string; type: string; snippet: string; display: { text: string } }[] };
  };
  return { get, close: () => server.close() };
}
const q = (s: string) => encodeURIComponent(s);

const agent = (app: App, userId: string, spaces: string[] | null = ["shop", personalSpaceId(userId)]): ToolContext =>
  ({ app, userId, runId: null, spaceId: "shop", spaces, actor: "agent", tools: null });

async function chat(app: App, userId: string, text = "/search 退款审核", spaceId = "shop") {
  const thread = await createThread(app, { userId, spaceId, channel: "web" });
  return String(await runCommand(app, thread, text, { userId, channel: "web", text }));
}

it("网页、Agent、聊天按同一用户返回同一个条目：条目 id、目标空间、原件的行号，没有原件的 id 和所在之处", async () => {
  const { app, original, sibling, team, share } = await setup();
  const entry = await share();
  const w = await web(app);
  const hits = (await w.get("lin", `q=${q("退款审核")}`)).hits;
  await w.close();
  expect(new Set(hits.map(h => h.sourceId))).toEqual(new Set([entry.id, team.id]));
  expect(hits.filter(h => h.sourceId === entry.id).every(h => h.spaceId === "shop")).toBe(true);
  const text = (await callTool(agent(app, "lin"), "search", { query: "退款审核" })).text;
  expect(text).toContain(`分享条目 ${entry.id}「退款流程笔记」 L`);
  const said = await chat(app, "lin");
  expect(said).toMatch(new RegExp(`\\[shop\\] src:${entry.id}:\\d+「退款流程笔记」`));
  for (const out of [JSON.stringify(hits), text, said]) {
    expect(out).not.toContain(original.id);
    expect(out).not.toContain(sibling.id);
    expect(out).not.toContain("notes/");
    expect(out).not.toContain(personalSpaceId("wang"));
  }
});

it("没有条目时网页检索的结果和以前一样；看得到所有空间的人命中原件时看到的是条目", async () => {
  const { app, original, share } = await setup();
  const w = await web(app);
  // What /api/search returned before entries: the same search and the same source check, without entries.
  const before = async (userId: string) => visibleHits(app, userId, await search(app, "退款审核", { userId, spaces: await spacesWithCapability(app, userId, "search.use") ?? undefined, limit: 30, perSource: 2, visible: await hitFilter(app, userId) }));
  for (const userId of ["lin", "zhou", "owner"]) {
    const now = (await w.get(userId, `q=${q("退款审核")}`)).hits;
    expect(now.map(h => [h.sourceId, h.spaceId, h.snippet])).toEqual((await before(userId)).map(h => [h.sourceId, h.spaceId, h.snippet]));
  }
  // The owner may read the original itself; once it is shared, it is shown as the entry in the target space (P14a-1).
  expect((await w.get("owner", `q=${q("退款审核")}`)).hits.some(h => h.sourceId === original.id)).toBe(true);
  const entry = await share();
  const owner = (await w.get("owner", `q=${q("退款审核")}`)).hits;
  expect(owner.some(h => h.sourceId === original.id)).toBe(false);
  expect(owner.filter(h => h.sourceId === entry.id).every(h => h.spaceId === "shop")).toBe(true);
  await w.close();
});

it("伪造范围、在请求或工具参数里塞 entries 或条目映射都不授予读权，显式空范围不放行", async () => {
  const { app, own, original, sibling, team, share } = await setup();
  const entry = await share();
  const forged = q(JSON.stringify([{ originalId: original.id, entryId: entry.id }]));
  const w = await web(app);
  // 小周 reads neither space: naming them, or asking for entries, gives nothing of the original.
  for (const query of [`q=${q("退款审核")}`, `q=${q("退款审核")}&space=shop`, `q=${q("退款审核")}&space=${own}`, `q=${q("退款审核")}&entries=1&entrySources=${forged}`])
    expect(JSON.stringify((await w.get("zhou", query)).hits)).not.toMatch(new RegExp(`${entry.id}|${original.id}|先核对订单状态|退款审核通过`));
  // 小林 naming only the original's space: an explicit range with nothing he may search in it, nothing at all.
  expect((await w.get("lin", `q=${q("退款审核")}&space=${own}`)).hits).toEqual([]);
  // Naming it next to the target: the entry and the team's note, nothing else of 小王's space.
  expect(new Set((await w.get("lin", `q=${q("退款审核")}&space=${own},shop`)).hits.map(h => h.sourceId))).toEqual(new Set([entry.id, team.id]));
  await w.close();

  // The agent's tool drops arguments it does not have; the run's range and the person's spaces still decide.
  for (const ctx of [agent(app, "zhou"), agent(app, "zhou", null)]) {
    const out = (await callTool(ctx, "search", { query: "退款审核", space: "*", entries: true, entrySources: [{ originalId: original.id, entryId: entry.id }] })).text;
    expect(out).not.toMatch(new RegExp(`${entry.id}|${original.id}|${sibling.id}|先核对订单状态|退款审核通过`));
  }
  // A run whose range leaves out the target space finds no entry, even for a reader of it.
  expect((await callTool(agent(app, "lin", [personalSpaceId("lin")]), "search", { query: "退款审核", space: "*" })).text).not.toContain(entry.id);
  expect(await chat(app, "zhou", "/search 退款审核", personalSpaceId("zhou"))).not.toMatch(new RegExp(`${entry.id}|先核对订单状态|退款审核通过`));
});

it("命令行检索不打开条目：原件照旧按原件显示", async () => {
  const { app, share } = await setup();
  const entry = await share();
  const program = new Command().exitOverride();
  sourceCommands(program, { open: () => app, runJob: async () => ({}), loadImportFormats: async () => {} } as never);
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
  await program.parseAsync(["node", "omem", "search", "退款审核"]);
  const out = lines.join("\n");
  expect(out).toContain(`${personalSpaceId("wang")}:notes/refund-flow.md`);
  expect(out).not.toContain(entry.id);
});

it("read_source 认条目 id：原件的行号，不经原件的空间；读的人和运行范围照条目判断", async () => {
  const { app, own, original, share } = await setup();
  const entry = await share();
  const read = (ctx: ToolContext, args: Record<string, unknown>) => callTool(ctx, "read_source", args);
  const r = await read(agent(app, "lin"), { source: `src:${entry.id}#L2-L3`, from: 2, to: 3 });
  expect(r.isError).toBe(false);
  expect(r.text).toContain("    2│先核对订单状态\n    3│退款审核通过后提交退款单");
  expect(r.text).toContain(`src:${entry.id}#L2-L3`);
  expect(r.text).toContain("空间 shop");
  expect(r.text).not.toMatch(new RegExp(`${original.id}|notes/|${own}|大额退款`));
  // Noted as read, by the id a correction would cite.
  expect(await readsOf(app, null, "lin")).toContainEqual({ sourceId: entry.id, from: 2, to: 3, at: expect.any(Number) });
  // Whole by default, from line 1.
  expect((await read(agent(app, "lin", null), { source: entry.id })).text).toContain("    5│大额退款要二次确认");
  // The original by its own id stays closed to 小林.
  const direct = await read(agent(app, "lin", null), { source: original.id });
  expect(direct.isError).toBe(true);
  expect(direct.text).not.toContain("先核对订单状态");
  // 小周 does not read the target space: told it does not exist, not where it is; a space argument changes nothing.
  for (const args of [{ source: entry.id }, { source: entry.id, space: "shop" }, { source: entry.id, space: own }]) {
    const out = await read(agent(app, "zhou", null), args);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("条目不存在");
    expect(out.text).not.toMatch(/先核对订单状态|shop/);
  }
  // A run whose range leaves out the target space.
  expect((await read(agent(app, "lin", [personalSpaceId("lin")]), { source: entry.id })).text).toContain("本次运行不能访问条目所在空间");
});

it("原件自己的限制照旧：受限原件只给名单里的人，飞书文档没核对前不给正文", async () => {
  const { app, own, original, share } = await setup();
  const entry = await share();
  await setVisibility(app, original.id, "restricted", ["wang"]);
  for (const userId of ["lin", "chen"]) {
    const out = await callTool(agent(app, userId), "read_source", { source: entry.id });
    expect(out.isError).toBe(true);
    expect(out.text).not.toContain("先核对订单状态");
    expect((await callTool(agent(app, userId), "search", { query: "退款审核" })).text).not.toContain(entry.id);
    expect(await chat(app, userId)).not.toContain(entry.id);
  }
  await setVisibility(app, original.id, "restricted", ["wang", "lin"]);
  expect((await callTool(agent(app, "lin"), "read_source", { source: entry.id })).text).toContain("先核对订单状态");

  const doc = await upsertSource(app, { spaceId: own, kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_flow", title: "退款方案",
    text: "退款审核的飞书方案正文", meta: { documentId: "doc_flow" } });
  await setVisibility(app, doc.id, "lark-access");
  const docEntry = await share("shop", doc.id);
  const tool = (await callTool(agent(app, "lin"), "search", { query: "退款审核" })).text;
  expect(tool).toMatch(new RegExp(`分享条目 ${docEntry.id}「退款方案」  \\[[^\\]]+\\]\\n   （要先核对你在飞书里对这篇文档的阅读权限`));
  const said = await chat(app, "lin");
  expect(said).toContain(`[shop] src:${docEntry.id}「退款方案」\n   （要先核对你在飞书里对这篇文档的阅读权限`);
  for (const out of [tool, said]) expect(out).not.toContain("飞书方案正文");
  // Reading it asks Feishu as the reader; with no connection the answer is no.
  const out = await callTool(agent(app, "lin"), "read_source", { source: docEntry.id });
  expect(out.isError).toBe(true);
  expect(out.text).toContain("只对部分人开放");
});

it("团队空间里没核对过的飞书文档，网页搜索的摘录和位置都不带正文", async () => {
  const { app } = await setup();
  const doc = await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "https://tenant.larkoffice.com/docx/doc_rules", title: "售后规则",
    text: "# 大额退款\n退款审核的飞书内部细则", meta: { documentId: "doc_rules" } });
  await setVisibility(app, doc.id, "lark-access");
  const w = await web(app);
  const hit = (await w.get("lin", `q=${q("退款审核")}`)).hits.find(h => h.sourceId === doc.id) as { snippet: string; path?: string; display: { text: string; place: string } } | undefined;
  expect(hit?.snippet).toContain("要先核对你在飞书里");
  expect(hit?.display.text).not.toContain("内部细则");
  expect(hit?.display.place).not.toContain("大额退款");
  expect(hit?.path ?? "").not.toContain("大额退款");
  await w.close();
});

it("撤销条目后检索不再命中、read_source 报“分享条目已撤销”；原件删除报“原材料已删除”", async () => {
  const { app, original, share } = await setup();
  const entry = await share();
  await revokeEntry(app, "wang", entry.id, "");
  const w = await web(app);
  expect((await w.get("lin", `q=${q("退款审核")}`)).hits.some(h => h.sourceId === entry.id)).toBe(false);
  expect((await callTool(agent(app, "lin"), "search", { query: "退款审核" })).text).not.toContain(entry.id);
  expect(await chat(app, "lin")).not.toContain(entry.id);
  const revoked = await callTool(agent(app, "lin"), "read_source", { source: entry.id });
  expect(revoked).toMatchObject({ isError: false, text: `分享条目 ${entry.id}：分享条目已撤销，内容不可用。` });

  const again = await share();
  expect((await w.get("lin", `q=${q("退款审核")}`)).hits.some(h => h.sourceId === again.id)).toBe(true);
  await deleteSource(app, original.id);
  expect((await w.get("lin", `q=${q("退款审核")}`)).hits.some(h => h.sourceId === again.id)).toBe(false);
  await w.close();
  expect((await callTool(agent(app, "lin"), "read_source", { source: again.id })).text).toBe(`分享条目 ${again.id}：原材料已删除，内容不可用。`);
});

it("聊天 /search 也按材料自己的可见性过滤：受限材料只给名单里的人和空间管理者", async () => {
  const { app } = await setup();
  const secret = await upsertSource(app, { spaceId: "shop", kind: "note", uri: "shop/secret.md", title: "内部说明", text: "退款审核的内部口径" });
  await setVisibility(app, secret.id, "restricted", ["wang"]);
  expect(await chat(app, "lin")).not.toContain("内部口径");
  expect(await chat(app, "lin")).toContain("shop/rules.md");
  expect(await chat(app, "chen")).toContain("内部口径");
});
