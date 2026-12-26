import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { resetLarkAuthForTests } from "../../../src/adapters/channels/lark/identity/lark-auth.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { importLarkDocument, startRefresh } from "../../../src/adapters/channels/lark/docs/lark-docs.ts";
import { clearWikiLocationCache, wikiChildren } from "../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { search } from "../../../src/context/search/search.ts";
import { applyNodeLevels, levelCounts, levelOf, reviewNodeLevel, setAttention, setNodeLevel } from "../../../src/context/sources/intake/attention.ts";
import { catalog, catalogChanged, chainOf, sourcesUnder, treeChildren } from "../../../src/context/sources/catalog.ts";
import { appendToSource, upsertSource } from "../../../src/context/sources/store.ts";
import { writeWorkFile } from "../../../src/context/sources/work.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

const ORIGIN = "https://tenant.larkoffice.com";
const KB = "7000000000000000002";
type Node = { title: string; parent?: string; children?: string[]; type?: string };

/** A knowledge base: 根目录 → 退款 → 退款方案（has a child nobody captured）; docs read by node token. */
const NODES: Record<string, Node> = {
  wroot: { title: "根目录", children: ["wrefund"] },
  wrefund: { title: "退款", parent: "wroot", children: ["wplan", "wsheet"] },
  wplan: { title: "退款方案", parent: "wrefund", children: ["wchild"] },
  wchild: { title: "退款方案附录", parent: "wplan" },
  wsheet: { title: "退款台账", parent: "wrefund", type: "sheet" },
};

function fakeLark(nodes: Record<string, Node>, docs: Record<string, string> = {}) {
  const calls: string[][] = [];
  setLarkCliForTests(async (args) => {
    calls.push(args);
    const flag = (name: string) => args[args.indexOf(name) + 1];
    const node = (token: string) => {
      const n = nodes[token];
      return { space_id: KB, node_token: token, parent_node_token: n.parent, obj_token: `obj_${token}`, obj_type: n.type ?? "docx", node_type: "origin", title: n.title, has_child: !!n.children?.length };
    };
    if (args[0] === "docs" && args[1] === "+fetch") {
      const token = flag("--doc").split("/").pop()!;
      const title = nodes[token]?.title ?? docs[token];
      if (!title) throw new Error("not found");
      return { ok: true, data: { document: { document_id: nodes[token] ? `obj_${token}` : token, revision_id: 1, content: `<title>${title}</title>\n${title} 的正文\n退款按已发货行计算` } } };
    }
    if (args[0] === "wiki" && args[1] === "+node-get") {
      const token = flag("--node-token").split("/").pop()!;
      const byObj = Object.keys(nodes).find((k) => `obj_${k}` === token);
      if (!nodes[token] && !byObj) return { ok: false, error: { code: 131014, message: "131014 not mounted in wiki" } };
      return { ok: true, data: node(byObj ?? token) };
    }
    if (args[0] === "wiki" && args[1] === "+node-list") return { ok: true, data: { nodes: (nodes[flag("--parent-node-token")]?.children ?? []).map(node), has_more: false } };
    if (args[0] === "wiki" && args[1] === "spaces") return { ok: true, data: { space: { space_id: KB, name: "项目 A 知识库" } } };
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  return calls;
}

afterEach(() => {
  setLarkCliForTests(null);
  resetLarkAuthForTests();
});

describe("the catalog of a space", () => {
  it("places every kind of original in a tree and keeps knowledge-base nodes with their ancestors", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    clearWikiLocationCache(app);
    fakeLark(NODES, { dxlinked: "接口说明", dxdirect: "周会纪要" });
    testLarkConfig(app).capture.docWikiChildren = 0;
    const plan = await importLarkDocument(app, "proj", `${ORIGIN}/wiki/wplan`, { depth: 0 });
    // A drive doc linked from the plan, and one given directly.
    const linked = (await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/docx/dxlinked`, title: "接口说明", text: "接口", meta: { via: "lark-cli", url: `${ORIGIN}/docx/dxlinked`, parentUrl: `${ORIGIN}/wiki/wplan` } })).id;
    const direct = (await upsertSource(app, { spaceId: "proj", kind: "doc", uri: `${ORIGIN}/docx/dxdirect`, title: "周会纪要", text: "周会", meta: { via: "lark-cli", url: `${ORIGIN}/docx/dxdirect` } })).id;
    const chatNow = (await appendToSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_demo", title: "oc_demo", lines: ["[10-29] 小王：退款上线了"], meta: { chatId: "oc_demo", chatMode: "group" } })).id;
    const chatOld = (await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_demo@2026-09", title: "退款群（2026-09 历史）", text: "[09-01] 小王：开始", meta: { chatId: "oc_demo", chatKind: "group", month: "2026-09", history: true } })).id;
    const dm = (await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_dm", title: "与 小王 的私聊", text: "你好", meta: { chatId: "oc_dm", chatMode: "p2p" } })).id;
    const image = (await upsertSource(app, { spaceId: "proj", kind: "image", uri: "lark:oc_demo/img_1.png", title: "img_1.png", text: "截图" })).id;
    const web = (await upsertSource(app, { spaceId: "proj", kind: "web", uri: "https://example.com/blog/refund", title: "退款最佳实践", text: "网页", meta: { url: "https://example.com/blog/refund" } })).id;
    const meeting = (await upsertSource(app, { spaceId: "proj", kind: "meeting", uri: "lark:minutes:m1", title: "妙记：周会", text: "会议", meta: { date: "2026-10-12" } })).id;
    const note = (await upsertSource(app, { spaceId: "proj", kind: "note", uri: "note/n1", title: "想法", text: "笔记" })).id;

    // The plan's node and every ancestor are kept, with the knowledge base's name.
    expect(await all(app.db, "select token, parent_token, title, source_id from wiki_nodes order by token")).toEqual(expect.arrayContaining([
      expect.objectContaining({ token: "wplan", parent_token: "wrefund", source_id: plan.id }),
      expect.objectContaining({ token: "wrefund", parent_token: "wroot", title: "退款", source_id: null }),
      expect.objectContaining({ token: "wroot", parent_token: null, title: "根目录" }),
    ]));
    expect(await one(app.db, "select name from wiki_spaces where id = ?", KB)).toEqual({ name: "项目 A 知识库" });

    const cat = await catalog(app, "proj");
    expect(chainOf(cat, plan.id)).toEqual([`wiki:${KB}`, "wn:wroot", "wn:wrefund", "wn:wplan"]);
    expect(chainOf(cat, linked)).toEqual(["lark-drive", `from:${plan.id}`, `src:${linked}`]);
    expect(chainOf(cat, direct)).toEqual(["lark-drive", "lark-drive:direct", `src:${direct}`]);
    expect(chainOf(cat, chatOld)).toEqual(["chat:group", "chat:oc_demo", `src:${chatOld}`]);
    expect(chainOf(cat, chatNow).slice(0, 2)).toEqual(["chat:group", "chat:oc_demo"]);
    expect(chainOf(cat, dm)[0]).toBe("chat:p2p");
    expect(chainOf(cat, image)).toEqual(["chat:group", "chat:oc_demo", "chat:oc_demo:images", `src:${image}`]);
    expect(chainOf(cat, web)).toEqual(["site:example.com", "site:example.com/blog", `src:${web}`]);
    expect(chainOf(cat, meeting)).toEqual(["kind:meeting", "kind:meeting:2026", "kind:meeting:2026-10", `src:${meeting}`]);
    expect(chainOf(cat, note)[0]).toBe("kind:note");
    // The chat is named after its best title, not the raw id.
    expect(cat.nodes.get("chat:oc_demo")?.title).toBe("退款群");

    // One level at a time, with counts; children seen when listing a node and nobody captured are greyed out with a link to capture them.
    await wikiChildren(app, { spaceId: KB, nodeToken: "wplan" }, 50);
    const top = await treeChildren(app, "proj", "");
    expect(top.nodes.map((n) => n.key)).toEqual([`wiki:${KB}`, "lark-drive", "chat:group", "chat:p2p", "site:example.com", "kind:meeting", "kind:note"]);
    expect(top.nodes.find((n) => n.key === "chat:group")?.count).toBe(3);
    const under = await treeChildren(app, "proj", "wn:wplan");
    expect(under.path.map((p) => p.title)).toEqual(["项目 A 知识库", "根目录", "退款", "退款方案"]);
    expect(under.nodes).toEqual([expect.objectContaining({ key: "wn:wchild", uncaptured: true, url: `${ORIGIN}/wiki/wchild`, count: 0 })]);
    expect((await treeChildren(app, "proj", "wn:wrefund")).nodes.map((n) => n.key)).toEqual(["wn:wplan"]);
    await wikiChildren(app, { spaceId: KB, nodeToken: "wrefund" }, 50);
    expect((await treeChildren(app, "proj", "wn:wrefund")).nodes.map((n) => [n.key, !!n.uncaptured]).sort()).toEqual([["wn:wplan", false], ["wn:wsheet", true]]);
    // Filters act on the counts and hide what is left empty.
    const chats = await treeChildren(app, "proj", "", { kind: "chat" });
    expect(chats.nodes.map((n) => [n.key, n.count])).toEqual([["chat:group", 2], ["chat:p2p", 1]]);
    expect((await treeChildren(app, "proj", "", { q: "退款最佳" })).nodes.map((n) => n.key)).toEqual(["site:example.com"]);
  });

  it("sets levels on folders: inherited by the subtree and later arrivals, under the owner's and the docs' own choices", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    const chat = async (i: number) => (await upsertSource(app, { spaceId: "proj", kind: "chat", uri: `lark:oc_noise@2026-0${i}`, title: `通知群（2026-0${i} 历史）`, text: `机器人通知 退款单 ${i}`, meta: { chatId: "oc_noise", chatKind: "group", month: `2026-0${i}` } })).id;
    const a = await chat(1), b = await chat(2);
    const keep = (await upsertSource(app, { spaceId: "proj", kind: "chat", uri: "lark:oc_team", title: "退款项目群", text: "退款单 讨论", meta: { chatId: "oc_team", chatMode: "group" } })).id;
    await setAttention(app, [b], "focus", "agent");

    // An agent's folder level does not override another agent's level on one doc.
    expect(await setNodeLevel(app, "proj", "chat:oc_noise", "ignore", "agent", { reason: "通知刷屏" })).toMatchObject({ changed: true, sources: 2 });
    expect(await levelOf(app, a, true)).toMatchObject({ level: "ignore", inherited: true });
    expect(await levelOf(app, b, true)).toMatchObject({ level: "focus", inherited: false });
    // The owner's folder level wins over an agent's doc level, and an agent cannot change it.
    await setNodeLevel(app, "proj", "chat:oc_noise", "ignore", "owner");
    expect(await levelOf(app, b, true)).toMatchObject({ level: "ignore", by: "owner", inherited: true });
    expect((await setNodeLevel(app, "proj", "chat:oc_noise", "focus", "agent")).kept).toBe(true);
    // A level the owner gave the doc itself beats the owner's folder level.
    await setAttention(app, [b], "reference", "owner");
    expect(await levelOf(app, b, true)).toMatchObject({ level: "reference", inherited: false });
    // Search and counts use the effective level; later archives of the chat inherit it.
    expect((await search(app, "退款单", { userId: "owner", spaces: ["proj"] })).map((h) => h.sourceId)).not.toContain(a);
    const c = await chat(3);
    await catalogChanged(app, "proj");
    await applyNodeLevels(app, "proj");
    expect((await levelOf(app, c, true)).level).toBe("ignore");
    expect(await levelCounts(app, null, "proj")).toEqual({ focus: 0, normal: 1, reference: 1, ignore: 2 });
    expect(sourcesUnder(await catalog(app, "proj"), "chat:oc_noise").sort()).toEqual([a, b, c].sort());
    expect((await levelOf(app, keep, true)).level).toBe("normal");

    // A rejected folder level is gone and the agent cannot set it again.
    await setNodeLevel(app, "proj", "chat:oc_team", "reference", "agent", { reason: "旧项目" });
    await reviewNodeLevel(app, "proj", "chat:oc_team", "reject");
    expect((await levelOf(app, keep, true)).level).toBe("normal");
    expect(await setNodeLevel(app, "proj", "chat:oc_team", "reference", "agent")).toMatchObject({ kept: true, rejected: true });
  });

  it("gives agents the tree: list_sources by node, set_source_attention on a folder", async () => {
    const app = await testApp();
    await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
    for (const i of [1, 2]) await upsertSource(app, { spaceId: "proj", kind: "chat", uri: `lark:oc_x@2026-0${i}`, title: `值班群（2026-0${i} 历史）`, text: "值班", meta: { chatId: "oc_x", chatKind: "group", month: `2026-0${i}` } });
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "proj", spaces: ["proj"], tools: null, actor: "agent" };
    const top = await callTool(ctx, "list_sources", {});
    expect(top.text).toContain("chat:group「群聊」2 份");
    const deep = await callTool(ctx, "list_sources", { under: "chat:group", depth: 2 });
    expect(deep.text).toContain("chat:oc_x「值班群」");
    expect(deep.text).toMatch(/src:\S+「2026-02」材料/);
    const set = await callTool(ctx, "set_source_attention", { level: "reference", reason: "历史值班记录", under: "chat:oc_x", space: "proj" });
    expect(set.text).toContain("下面 2 份");
    expect((await callTool(ctx, "list_sources", { under: "chat:group" })).text).toContain("〔仅检索〕");
    expect((await callTool(ctx, "list_sources", { under: "nope" })).isError).toBe(true);
  });

  it("groups wiki and document copies at the same knowledge-base node", async () => {
    const app = await testApp();
    const meta = { via: "lark-cli", wikiSpaceId: "kb1", wikiSpaceName: "项目 A 知识库", wikiNodeToken: "n2", wikiParentNodeToken: "n1", wikiParentTitle: "方案", documentId: "dx2", wikiMetadataCheckedAt: "2026-10-01" };
    const wikiCopy = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `${ORIGIN}/wiki/n2`, title: "退款方案", text: "a", meta: { ...meta, url: `${ORIGIN}/wiki/n2` } })).id;
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `${ORIGIN}/docx/dx2`, title: "退款方案", text: "a", meta: { ...meta, url: `${ORIGIN}/docx/dx2` } });
    await run(app.db, "insert into wiki_spaces(id, name) values('kb1', '项目 A 知识库')");
    await run(app.db, `insert into wiki_nodes(token, wiki_space_id, parent_token, title, source_id) values
      ('n1','kb1',null,'方案',null), ('n2','kb1','n1','退款方案',?)`, wikiCopy);
    expect(await all(app.db, "select token, wiki_space_id, parent_token, title, source_id, checked_at from wiki_nodes order by token")).toEqual([
      { token: "n1", wiki_space_id: "kb1", parent_token: null, title: "方案", source_id: null, checked_at: null },
      { token: "n2", wiki_space_id: "kb1", parent_token: "n1", title: "退款方案", source_id: wikiCopy, checked_at: null },
    ]);
    expect(await one(app.db, "select name from wiki_spaces where id = 'kb1'")).toEqual({ name: "项目 A 知识库" });
    await catalogChanged(app);
    const cat = await catalog(app, "personal");
    expect(chainOf(cat, wikiCopy)).toEqual(["wiki:kb1", "wn:n1", "wn:n2"]);
    expect((await treeChildren(app, "personal", "wn:n2")).nodes).toHaveLength(1);
  });

  it("refreshes the knowledge-base place only of docs never checked when asked for `unchecked`", async () => {
    const app = await testApp();
    const doc = async (uri: string, meta: Record<string, unknown>) => (await upsertSource(app, { spaceId: "personal", kind: "doc", uri, title: uri, text: uri, meta: { via: "lark-cli", url: uri, ...meta } })).id;
    const never = await doc(`${ORIGIN}/wiki/w1`, {});
    const old = await doc(`${ORIGIN}/wiki/w2`, { wikiMetadataCheckedAt: "2026-10-01", wikiNodeToken: "w2" });
    const fresh = await doc(`${ORIGIN}/wiki/w3`, { wikiMetadataCheckedAt: "2026-10-01", wikiNodeToken: "w3" });
    const drive = await doc(`${ORIGIN}/docx/d1`, { wikiMetadataCheckedAt: "2026-10-01" });
    await run(app.db, "insert into wiki_nodes(token, wiki_space_id, title, checked_at) values('w3', 'kb', 'w3', '2026-10-30'), ('w2', 'kb', 'w2', null)");
    const s = await startRefresh(app, { metadataOnly: true, unchecked: true });
    expect(s.todo.sort()).toEqual([never, old].sort());
    expect(s.todo).not.toContain(fresh);
    expect(s.todo).not.toContain(drive);
  });

  it("titles a knowledge base Feishu will not name by a page in it, and folders it cannot read say so; the owner can name it", async () => {
    const app = await testApp();
    await run(app.db, "insert into wiki_spaces(id, name) values('kbx', '')");
    await run(app.db, "insert into wiki_nodes(token, wiki_space_id, parent_token, title, error) values('top', 'kbx', 'hidden', '使用手册', null), ('hidden', 'kbx', null, '', '131006'), ('leaf', 'kbx', 'top', '模型列表', null)");
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `${ORIGIN}/wiki/leaf`, title: "模型列表", text: "x", meta: { via: "lark-cli", url: `${ORIGIN}/wiki/leaf`, wikiNodeToken: "leaf", wikiSpaceId: "kbx" } });
    await catalogChanged(app);
    const root = (await treeChildren(app, "personal", "")).nodes.find((n) => n.kind === "wiki-space")!;
    expect(root).toMatchObject({ key: "wiki:kbx", title: "「使用手册」所在的知识库", unnamed: true });
    expect((await treeChildren(app, "personal", "wiki:kbx")).nodes.map((n) => n.title)).toEqual(["（无权限或未读取的上级）"]);
    expect((await treeChildren(app, "personal", "wiki:kbx:orphan")).nodes.map((n) => n.title)).toEqual(["（无权限查看的目录）"]);
    await run(app.db, "update wiki_spaces set name = '模型平台' where id = 'kbx'");
    await catalogChanged(app);
    const named = (await treeChildren(app, "personal", "")).nodes.find((n) => n.kind === "wiki-space")!;
    expect(named.title).toBe("模型平台");
    expect(named.unnamed).toBeUndefined();
  });

  it("files work files by their folders under 工作文件; loose ones by month, 关注 at the top as before", async () => {
    const app = await testApp();
    const def = (await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/数据/口径/商城/订单表.md", title: "订单表", text: "# 订单表\n口径" })).id;
    const lookup = await writeWorkFile(app, { spaceId: "personal", path: "数据/查数/2026-11-03 退款.md", text: "查了退款笔数" });
    const loose = (await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/草稿.md", title: "草稿", text: "x" })).id;
    const watch = (await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/关注/退款群/做法.md", title: "做法", text: "x" })).id;
    await catalogChanged(app);

    const cat = await catalog(app, "personal");
    expect(chainOf(cat, def)).toEqual(["kind:work", "work-dir:数据", "work-dir:数据/口径", "work-dir:数据/口径/商城", `src:${def}`]);
    // A lookup record is a process record (ignored by rule): kept out of search, still in the tree.
    expect(lookup.process).toBe(true);
    expect(chainOf(cat, lookup.id)).toEqual(["kind:work", "work-dir:数据", "work-dir:数据/查数", `src:${lookup.id}`]);
    expect(chainOf(cat, loose)).toEqual(["kind:work", expect.stringMatching(/^kind:work:\d{4}-\d{2}$/), `src:${loose}`]);
    expect(chainOf(cat, watch)).toEqual(["work-dir:关注", "work-dir:关注/退款群", `src:${watch}`]);

    // Folders come before the months; inside a folder, by name; counts and folder levels as for any folder.
    const work = await treeChildren(app, "personal", "kind:work");
    expect(work.nodes.map((n) => [n.kind, n.title])).toEqual([["dir", "数据"], ["period", expect.stringMatching(/^\d{4}-\d{2}$/)]]);
    expect(work.nodes[0].count).toBe(2);
    expect((await treeChildren(app, "personal", "work-dir:数据")).nodes.map((n) => n.title)).toEqual(["口径", "查数"]);
    await setNodeLevel(app, "personal", "work-dir:数据/口径", "focus", "owner");
    expect((await levelOf(app, def, true)).level).toBe("focus");
    // The web tree puts the lookup record under 已忽略, where the same folders lead to it.
    expect((await treeChildren(app, "personal", "work-dir:数据", { fold: true })).nodes.map((n) => n.title)).toEqual(["口径"]);
    expect((await treeChildren(app, "personal", "work-dir:数据/查数", { fold: true, level: "ignore" })).nodes.map((n) => n.sourceId)).toEqual([lookup.id]);
  });

  it("folds the web tree: ignored originals are counted apart, pages alone in their knowledge base share one folder", async () => {
    const app = await testApp();
    const doc = async (token: string, kb: string, title: string) =>
      (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `${ORIGIN}/wiki/${token}`, title, text: "x", meta: { via: "lark-cli", url: `${ORIGIN}/wiki/${token}`, wikiNodeToken: token, wikiSpaceId: kb } })).id;
    await run(app.db, "insert into wiki_spaces(id, name) values('kb1', ''), ('kb2', ''), ('kb3', '项目 A 知识库'), ('kb4', '项目 B 知识库'), ('kb5', '')");
    await run(app.db, "insert into wiki_nodes(token, wiki_space_id, parent_token, title) values('a1', 'kb1', null, '转让帖'), ('b1', 'kb2', 'b0', '周报'), ('b0', 'kb2', null, '团队'), ('c1', 'kb3', null, '退款方案'), ('d1', 'kb4', null, '首页'), ('d2', 'kb4', null, '排期'), ('d3', 'kb4', null, '没采集的页面'), ('e1', 'kb5', null, '接龙')");
    const a1 = await doc("a1", "kb1", "转让帖");
    await doc("b1", "kb2", "周报");
    await doc("c1", "kb3", "退款方案");
    await doc("d1", "kb4", "首页");
    await doc("d2", "kb4", "排期");
    const e1 = await doc("e1", "kb5", "接龙");
    await setAttention(app, [e1], "ignore", "agent");
    await catalogChanged(app);

    // Agents and the plain tree: one folder per knowledge base, ignored ones included.
    const plain = await treeChildren(app, "personal", "");
    expect(plain.nodes.filter((n) => n.kind === "wiki-space")).toHaveLength(5);
    expect(plain).not.toHaveProperty("ignored");

    const top = await treeChildren(app, "personal", "", { fold: true });
    expect(top.total).toBe(6);
    expect(top.ignored).toBe(1);
    // 项目 B 知识库 has two pages and stays a folder; the three with one page become one row; the ignored one is gone.
    expect(top.nodes.map((n) => [n.kind, n.title, n.count])).toEqual([["wiki-space", "项目 B 知识库", 2], ["loose", "零散的知识库文档", 3]]);
    const loose = await treeChildren(app, "personal", "~loose", { fold: true });
    expect(loose.nodes.map((n) => [n.title, n.sourceId ? "doc" : "", n.from ?? ""])).toEqual([["退款方案", "doc", "项目 A 知识库"], ["周报", "doc", ""], ["转让帖", "doc", ""]].sort((x, y) => x[0].localeCompare(y[0], "zh")));
    expect(loose.nodes.find((n) => n.title === "周报")!.key).toBe("wn:b1");

    // What was put aside is read with the level filter, folded the same way once there are enough.
    const aside = await treeChildren(app, "personal", "", { fold: true, level: "ignore" });
    expect(aside.nodes.map((n) => [n.kind, n.count])).toEqual([["wiki-space", 1]]);
    expect(aside).not.toHaveProperty("ignored");

    // A level set on the knowledge base keeps its folder, so the owner can still change it there.
    await setNodeLevel(app, "personal", "wiki:kb1", "reference", "owner");
    await catalogChanged(app);
    const kept = await treeChildren(app, "personal", "", { fold: true });
    expect(kept.nodes.filter((n) => n.kind === "loose")).toHaveLength(0);
    expect(kept.nodes.filter((n) => n.kind === "wiki-space")).toHaveLength(4);

    // An ignored page above a page still read keeps its place; the keyword search shows ignored ones again.
    await setNodeLevel(app, "personal", "wiki:kb1", null, "owner");
    await setAttention(app, [a1], "ignore", "owner");
    await catalogChanged(app);
    expect((await treeChildren(app, "personal", "", { fold: true })).ignored).toBe(2);
    expect((await treeChildren(app, "personal", "", { fold: true, q: "转让" })).nodes.map((n) => n.count)).toEqual([1]);
  });
});
