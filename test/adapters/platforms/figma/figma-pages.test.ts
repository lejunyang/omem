import { afterAll, describe, expect, it } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { all, one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { addWatch, listWatches, savePlatformDoc, syncWatches } from "../../../../src/kernel/modules/plugins/catalog/platforms.ts";
import { loadPlugins } from "../../../../src/kernel/modules/plugins/registry.ts";
import type { PluginConnection } from "../../../../src/kernel/modules/plugins/types.ts";
import { readFile, readPage, renderPage, type FigmaComment, type FigmaNode } from "../../../../plugins/figma/pages.ts";
import { testApp } from "../../../helpers.ts";

/**
 * A Figma file kept page by page (plugins/figma/pages.ts, docs/v2/adapters/connectors.md): frames with their
 * text in reading order, headings by size, links, comments on their page; a watched file yields its
 * pages when it changed and the source of the whole file kept before goes.
 */
type Fig = { name: string; lastModified: string; pages: FigmaNode[]; comments?: FigmaComment[] };
const files = new Map<string, Fig>();
const calls: string[] = [];

const box = (x: number, y: number, size: number) => ({ x, y, width: 80, height: Math.round(size * 1.4) });
const t = (id: string, characters: string, x: number, y: number, size = 14, extra: Partial<FigmaNode> = {}): FigmaNode => ({ id, name: characters.slice(0, 8), type: "TEXT", characters, style: { fontSize: size }, absoluteBoundingBox: box(x, y, size), ...extra });
const frame = (id: string, name: string, children: FigmaNode[], type = "FRAME"): FigmaNode => ({ id, name, type, children, absoluteBoundingBox: box(0, 0, 400) });
const page = (id: string, name: string, children: FigmaNode[]): FigmaNode => ({ id, name, type: "CANVAS", children });

function find(n: FigmaNode, id: string): FigmaNode | null {
  if (n.id === id) return n;
  for (const c of n.children ?? []) {
    const hit = find(c, id);
    if (hit) return hit;
  }
  return null;
}
const shallow = (n: FigmaNode, depth: number): FigmaNode => ({ ...n, children: depth <= 0 ? undefined : n.children?.map((c) => shallow(c, depth - 1)) });

/** Figma's REST API for the files above: the page list (depth=1), path to a node (ids=), nodes, comments. */
function answer(url: string): Response {
  calls.push(url);
  const u = new URL(url, "https://api.figma.com");
  const m = /^\/v1\/files\/([^/]+)(\/nodes|\/comments)?$/.exec(u.pathname);
  const f = m && files.get(decodeURIComponent(m[1]));
  if (!m || !f) return new Response("not found", { status: 404 });
  const doc: FigmaNode = { id: "0:0", name: "Document", type: "DOCUMENT", children: f.pages };
  const ok = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
  if (m[2] === "/comments") return ok({ comments: f.comments ?? [] });
  const depth = u.searchParams.get("depth") ? Number(u.searchParams.get("depth")) : Infinity;
  if (m[2] === "/nodes") {
    const id = u.searchParams.get("ids")!;
    const n = find(doc, id);
    return ok({ name: f.name, lastModified: f.lastModified, nodes: { [id]: n ? { document: shallow(n, depth) } : null } });
  }
  const ids = u.searchParams.get("ids");
  const pages = ids ? f.pages.filter((p) => find(p, ids)) : f.pages;
  return ok({ name: f.name, lastModified: f.lastModified, document: shallow({ ...doc, children: pages }, depth) });
}
const conn: PluginConnection = { account: "a", scopes: [], base: "https://api.figma.com", fetch: async (path) => answer(path) };

describe("Figma pages", async () => {
  // ---- writing a page -----------------------------------------------------------
  const palette = frame("2:0", "色板", [
    // Out of order on purpose: rows by position, cells left to right.
    t("2:5", "背景", 200, 140),
    t("2:3", "主色", 200, 102),
    t("2:9", "常规", 400, 180),
    t("2:1", "颜色", 0, 20, 32),
    t("2:4", "按钮、链接", 400, 100),
    t("2:7", "#FFFFFF", 0, 180),
    t("2:6", "常规", 400, 140),
    t("2:2", "#1F6FEB", 0, 100),
    t("2:8", "背景", 200, 180),
    t("2:10", "品牌色", 0, 60, 20),
    t("2:11", "#F5F5F5", 0, 140),
    t("2:12", "看不到", 0, 300, 14, { visible: false }),
  ]);
  const links = frame("3:0", "入口", [
    t("3:1", "PC 设计组件", 0, 10, 14, { style: { fontSize: 14, hyperlink: { type: "URL", url: "https://ui.acme.test/pc" } } }),
    // “前端组件” (characters 2–5) carries its own link.
    t("3:2", "见 前端组件 和规范", 0, 40, 14, { characterStyleOverrides: [0, 0, 1, 1, 1, 1], styleOverrideTable: { "1": { hyperlink: { type: "URL", url: "https://ui.acme.test/web" } } } }),
    t("3:3", "返回首页", 0, 70, 14, { style: { fontSize: 14, hyperlink: { type: "NODE", nodeID: "5:6" } } }),
    t("3:4", "第一行\n第二行", 0, 100),
  ]);
  const unnamed = frame("4:0", "Frame 12", [t("4:1", "退款列表", 0, 0, 24), t("4:2", "筛选", 0, 40), { id: "4:3", name: "卡片", type: "INSTANCE", children: [t("4:4", "申请中", 0, 80)] }]);
  const buttons = frame("6:0", "按钮", [{ id: "6:1", name: "size=large", type: "COMPONENT", children: [] }, { id: "6:2", name: "size=small", type: "COMPONENT", children: [] }], "COMPONENT_SET");
  const bare = frame("7:0", "", [{ id: "7:1", name: "图标/关闭", type: "COMPONENT", children: [] }]);
  const loose = t("8:1", "页面备注", 0, 900);

  it("writes frames as sections, text in reading order without dropping repeats, headings by size", () => {
    const r = renderPage("K1", page("1:0", "颜色", [palette, loose]), { level: 2 });
    expect(r.text).toContain(
      ["## 色板", "", "[在 Figma 打开](https://www.figma.com/design/K1?node-id=2-0)", "", "### 颜色", "", "#### 品牌色", "", "- #1F6FEB | 主色 | 按钮、链接", "- #F5F5F5 | 背景 | 常规", "- #FFFFFF | 背景 | 常规"].join("\n"),
    );
    expect(r.text).not.toContain("看不到");
    expect(r.text).toContain("## （画框以外的文字）\n\n- 页面备注");
    expect(r.where.get("2:4")).toBe("色板");
  });

  it("keeps links, whole and on a stretch, and a link to a node as its Figma address", () => {
    const r = renderPage("K1", page("1:0", "入口", [links]), { level: 2 });
    expect(r.text).toContain("- [PC 设计组件](https://ui.acme.test/pc)");
    expect(r.text).toContain("- 见 [前端组件](https://ui.acme.test/web) 和规范");
    expect(r.text).toContain("- [返回首页](https://www.figma.com/design/K1?node-id=5-6)");
    expect(r.text).toContain("- 第一行 / 第二行");
  });

  it("names an unnamed frame by its largest text, lists component sets once, reads instances' text", () => {
    const r = renderPage("K1", page("1:0", "列表", [unnamed, buttons, bare]), { level: 2 });
    expect(r.text).toContain("## 退款列表\n\n[在 Figma 打开](https://www.figma.com/design/K1?node-id=4-0)\n\n- 筛选\n- 申请中");
    expect(r.text).not.toContain("Frame 12");
    expect(r.text).not.toContain("size=large");
    // Frames without text get no section of their own; their components are named once at the end.
    expect(r.text).not.toContain("## 按钮");
    expect(r.text).not.toContain("## 画框 7:0");
    expect(r.text).toContain("## （没有文字的组件）\n\n- 组件：按钮、图标/关闭");
    // One frame's text is capped.
    const long = renderPage("K1", page("1:0", "长", [frame("9:0", "说明", Array.from({ length: 50 }, (_, i) => t(`9:${i + 1}`, `第 ${i} 条说明文字`, 0, i * 30)))]), { level: 2, frameChars: 200 });
    expect(long.text).toContain("（这个画框的文字超过 200 字符，后面的没列）");
    expect(long.text).not.toContain("第 49 条");
  });

  // ---- reading -------------------------------------------------------------------
  files.set("K1", {
    name: "示例商城规范",
    lastModified: "2026-12-01T00:00:00Z",
    pages: [page("1:0", "颜色", [palette]), page("1:1", "———", [t("1:9", "分隔", 0, 0)]), page("1:2", "入口", [links]), page("1:3", "空白", [frame("1:4", "空", [])])],
    comments: [
      { id: "c1", message: "主色再深一点", created_at: "2026-12-01T10:00:00Z", user: { handle: "小王" }, client_meta: { node_id: "3:2" } },
      { id: "c2", parent_id: "c1", message: "好", created_at: "2026-12-01T11:00:00Z", user: { handle: "小林" } },
      { id: "c3", message: "整体看一下", created_at: "2026-12-01T09:00:00Z", user: { handle: "小林" } },
    ],
  });

  it("reads one page by key:id or by a link to a node on it, with the comments on it", async () => {
    const p = await readPage(conn, "K1:1:2");
    expect(p).toMatchObject({ id: "K1:1:2", title: "示例商城规范 · 入口", url: "https://www.figma.com/design/K1?node-id=1-2", updatedAt: "2026-12-01T00:00:00Z" });
    expect(p.text).toContain("## 评论\n\n- 小王 · 2026-12-01 10:00：主色再深一点（在“入口”）\n  - 小林");
    // The unpinned comment belongs to the first page.
    expect(p.text).not.toContain("整体看一下");
    const first = await readPage(conn, "https://www.figma.com/design/K1/x?node-id=2-4");
    expect(first.id).toBe("K1:1:0");
    expect(first.text).toContain("整体看一下");
    expect(first.text).not.toContain("主色再深一点");
    await expect(readPage(conn, "K1")).rejects.toThrow(/文件 key/);
  });

  it("gives up on a page too large and says so, and caps a whole file by pages", async () => {
    const big = await readPage(conn, "K1:1:0", { maxBytes: 1000 });
    expect(big.title).toBe("示例商城规范 · 颜色");
    expect(big.text).toBe("这一页太大，没读：颜色（1 个顶层节点）");
    // Even the list of what is on it is too large.
    expect((await readPage(conn, "K1:1:0", { maxBytes: 50 })).text).toBe("这一页太大，没读：颜色（顶层节点太多）");
    const whole = await readFile(conn, "K1");
    expect(whole.title).toBe("示例商城规范");
    expect(whole.text).toContain("## 颜色\n\n### 色板\n\n[在 Figma 打开](https://www.figma.com/design/K1?node-id=2-0)\n\n#### 颜色\n\n##### 品牌色");
    expect(whole.text).toContain("## 入口\n\n### 入口");
    expect(whole.text).not.toContain("分隔");
    expect(whole.text).toContain("- 小王 · 2026-12-01 10:00：主色再深一点（在“入口 · 入口”）");
    const capped = await readFile(conn, "K1", { maxChars: 50 });
    expect(capped.text).toContain("（已截断：超过 50 字符）");
    expect(capped.text).toContain("（还有 2 个页面没列，盯着这个文件（connect_watch）可以按页面存）");
  });

  // ---- watching ------------------------------------------------------------------
  const app = await testApp();
  setAuthFetchForTests((async (url: string | URL | Request) => answer(String(url))) as typeof fetch);
  afterAll(() => setAuthFetchForTests(null));
  await loadPlugins(app);
  await createUser(app, { name: "小安", id: "ann" });
  await storeConnection(app, { userId: "ann", provider: "connect-figma", accountId: "a", accountName: "小安", scopes: [], accessToken: "tok", expiresIn: 3600 });
  const ctx = async () => (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: "personal-ann", spaces: null, tools: null, actor: "agent", userId: "ann" })))!;
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await callTool(await ctx(), name, args);
    if (r.isError) throw new Error(r.text);
    return r.text;
  };
  const sources = () => all<{ uri: string; title: string; text: string; deleted_at: string | null; updated_at: string }>(app.db, "select uri, title, text, deleted_at, updated_at from sources where uri like 'figma:%' order by uri");

  it("keeps a watched file page by page, and the whole-file source kept before goes", async () => {
    // Kept whole before pages were.
    await savePlatformDoc(app, { userId: "ann", spaceId: "personal-ann", provider: "connect-figma", kind: "file", id: "K1", doc: { title: "示例商城规范", text: "旧的整份大纲" } });
    expect(await tool("connect_watch", { provider: "figma", kind: "file", target: "https://www.figma.com/design/K1/x", title: "规范" })).toMatch(/已盯着/);
    await syncWatches(app, { force: true });
    const w = (await listWatches(app, "ann"))[0];
    expect(w.lastError).toBeNull();
    // The file's time, then its comments: how many and the latest.
    expect((await one<{ cursor: string }>(app.db, "select cursor from platform_watches where id = ?", w.id))?.cursor).toBe("2026-12-01T00:00:00Z 3 2026-12-01T11:00:00Z");
    const live = (await sources()).filter((s) => !s.deleted_at);
    // The divider page and the page without text make none.
    expect(live.map((s) => [s.uri, s.title])).toEqual([
      ["figma:page/K1:1:0", "示例商城规范 · 颜色"],
      ["figma:page/K1:1:2", "示例商城规范 · 入口"],
    ]);
    expect(live[0].text).toContain("- #F5F5F5 | 背景 | 常规");
    const old = (await sources()).find((s) => s.uri === "figma:file/K1")!;
    expect(old.deleted_at).not.toBeNull();
    expect(old.text).toBe("");
    expect(live[1].text).toContain("## 评论\n\n- 小王");
  });

  it("reads nothing again until the file or its comments changed, and a page that stayed the same is not changed", async () => {
    calls.length = 0;
    await syncWatches(app, { force: true });
    expect(calls.filter((c) => c.includes("/nodes"))).toEqual([]);
    // Asked once each pass: comments do not move the file's time.
    expect(calls.filter((c) => c.includes("/comments")).length).toBe(1);
    const f = files.get("K1")!;
    f.comments!.push({ id: "c4", message: "已改", created_at: "2026-12-01T12:00:00Z", user: { handle: "小王" }, client_meta: { node_id: "2:2" } });
    await syncWatches(app, { force: true });
    expect((await sources()).find((s) => s.uri === "figma:page/K1:1:0")!.text).toContain("已改（在“色板”）");
    const before = await sources();
    f.lastModified = "2026-12-02T00:00:00Z";
    f.pages[2] = page("1:2", "入口", [frame("3:0", "入口", [t("3:9", "新入口", 0, 0)])]);
    calls.length = 0;
    const r = await syncWatches(app, { force: true });
    expect(r.saved).toBe(1);
    expect(calls.filter((c) => c.includes("/comments")).length).toBe(1);
    const after = await sources();
    expect(after.find((s) => s.uri === "figma:page/K1:1:0")!.updated_at).toBe(before.find((s) => s.uri === "figma:page/K1:1:0")!.updated_at);
    expect(after.find((s) => s.uri === "figma:page/K1:1:2")!.text).toContain("新入口");
  });

  it("撤回写权限后，自动同步不读平台，也不删掉原空间的整份材料", async () => {
    const spaceId = "designs", provider = "connect-figma", kind = "file", target = "K3";
    files.set(target, { name: "旧稿", lastModified: "2026-12-03T00:00:00Z", pages: [] });
    await createSpace(app, { id: spaceId, kind: "project", name: "设计稿" });
    await addMember(app, spaceId, "ann", "editor");
    const original = await savePlatformDoc(app, { userId: "ann", spaceId, provider, kind, id: target, doc: { title: "旧稿", text: "保留原稿" } });
    const watch = await addWatch(app, "ann", { provider, kind, target, spaceId });
    await addMember(app, spaceId, "ann", "reader");
    calls.length = 0;
    const result = await syncWatches(app, { id: watch.id });
    expect(await one(app.db, "select text, deleted_at from sources where id = ?", original.id)).toEqual({ text: "保留原稿", deleted_at: null });
    expect(result).toMatchObject({ failed: 1, saved: 0 });
    expect(calls).toHaveLength(0);
    expect((await listWatches(app, "ann")).find(w => w.id === watch.id)?.lastError).toContain("无权写空间");
    await addMember(app, spaceId, "ann", "editor");
    expect(await syncWatches(app, { id: watch.id })).toMatchObject({ failed: 0, saved: 1 });
  });

  it("keeps a file in a watched project by its pages", async () => {
    files.set("K2", { name: "退款流程", lastModified: "2026-12-03T00:00:00Z", pages: [page("1:0", "退款列表", [frame("2:0", "列表", [t("2:1", "申请退款", 0, 0)])])] });
    const prev = answer;
    setAuthFetchForTests((async (url: string | URL | Request) => {
      if (/\/v1\/projects\/P1\/files/.test(String(url))) return new Response(JSON.stringify({ files: [{ key: "K2", last_modified: "2026-12-03T00:00:00Z" }] }));
      return prev(String(url));
    }) as typeof fetch);
    await tool("connect_watch", { provider: "figma", kind: "project", target: "P1", title: "退款项目" });
    await syncWatches(app, { force: true });
    expect((await sources()).find((s) => s.uri === "figma:page/K2:1:0")?.title).toBe("退款流程 · 退款列表");
    expect((await sources()).some((s) => s.uri === "figma:file/K2")).toBe(false);
  });
});
