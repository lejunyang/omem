import { seqMap } from "../../../../../src/core/seq.ts";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../../src/agents/tools.ts";
import { createRun, listRuns } from "../../../../../src/kernel/agent/run/runs.ts";
import { resetLarkAuthForTests } from "../../../../../src/adapters/channels/lark/identity/lark-auth.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { importLarkDocument } from "../../../../../src/adapters/channels/lark/docs/lark-docs.ts";
import {
  backfillFailures, digestPending, discoverKnowledgeBases, getKb, kbAction, knowledgeNightly, knowledgeOverview, listFailures, listKnowledgeBases, notifyProposals, pickForPace, proposeMapping,
  readKnowledgeDaily, readsSince, retryFailures, setKbThrottleForTests, splitBudget, tickKnowledgePace, walkSample,
} from "../../../../../src/adapters/channels/lark/docs/lark-knowledge.ts";
import { continueCrawl, crawlLoop, getCrawl, listCrawls, startSpaceCrawl, stopCrawl } from "../../../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import * as documentAccess from "../../../../../src/adapters/channels/lark/docs/import.ts";
import * as db from "../../../../../src/core/db.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { configSchema } from "../../../../../src/core/config.ts";
import { listNotifications } from "../../../../../src/kernel/asks/notify.ts";
import { runPeerCommand } from "../../../../../src/kernel/peers/peer-exec.ts";
import { createSpace, findSpace } from "../../../../../src/core/spaces.ts";
import { setDirHome } from "../../../../../src/context/sources/intake/kb-home.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

const ORIGIN = "https://tenant.larkoffice.com";
const LIBRARY = "7100000000000000009";

type Node = { title: string; space: string; parent?: string; type?: string };
type Kb = { id: string; name: string; description?: string; type?: string };

/**
 * A fake lark-cli with several knowledge bases: the listing (`+space-list`, paged or not), the
 * personal library, nodes by token (top-level ones have no parent), and docs fetched by node token.
 */
function fakeLark(state: { kbs: Kb[]; nodes: Record<string, Node>; more?: boolean; noLibrary?: boolean; loggedIn?: boolean; fail?: Record<string, string> }) {
  const calls: string[][] = [];
  setLarkCliForTests(async (args) => {
    calls.push(args);
    const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
    const node = (token: string) => {
      const n = state.nodes[token];
      const kids = Object.values(state.nodes).some((x) => x.parent === token);
      return { space_id: n.space, node_token: token, parent_node_token: n.parent, obj_token: `obj_${token}`, obj_type: n.type ?? "docx", node_type: "origin", title: n.title, has_child: kids };
    };
    if (args[0] === "auth" && args[1] === "status") return state.loggedIn === false ? { ok: true, identities: {} } : { ok: true, identities: { user: { openId: "ou_me", userName: "本人", scope: "wiki:wiki:readonly" } } };
    if (args[0] === "wiki" && args[1] === "+space-list")
      return { ok: true, data: { spaces: state.kbs.map((k) => ({ space_id: k.id, name: k.name, description: k.description ?? "", space_type: k.type ?? "team", visibility: "private" })), has_more: !!state.more } };
    if (args[0] === "wiki" && args[1] === "spaces" && args[2] === "get") {
      const id = JSON.parse(flag("--params")!).space_id;
      if (id === "my_library") {
        if (state.noLibrary) return { ok: false, error: { code: 99991400, message: "temporary failure" } };
        return { ok: true, data: { space: { space_id: LIBRARY, name: "我的文档库", space_type: "my_library" } } };
      }
      return { ok: true, data: { space: { space_id: id, name: state.kbs.find((k) => k.id === id)?.name ?? "知识库" } } };
    }
    if (args[0] === "wiki" && args[1] === "+node-list") {
      const space = flag("--space-id")!;
      const parent = flag("--parent-node-token");
      const list = Object.keys(state.nodes).filter((t) => state.nodes[t].space === space && (parent ? state.nodes[t].parent === parent : !state.nodes[t].parent));
      // Pages of --page-size, the token is the offset.
      const size = Number(flag("--page-size") ?? 50);
      const from = Number(flag("--page-token") ?? 0);
      const more = from + size < list.length;
      return { ok: true, data: { nodes: list.slice(from, from + size).map(node), has_more: more, ...(more ? { page_token: String(from + size) } : {}) } };
    }
    if (args[0] === "wiki" && args[1] === "+node-get") {
      const token = flag("--node-token")!.split("/").pop()!;
      if (!state.nodes[token]) return { ok: false, error: { code: 131014, message: "131014 not mounted in wiki" } };
      return { ok: true, data: node(token) };
    }
    if (args[0] === "docs" && args[1] === "+fetch") {
      const token = flag("--doc")!.split("/").pop()!;
      const n = state.nodes[token];
      if (!n) throw new Error("not found");
      if (state.fail?.[token]) throw new Error(state.fail[token]);
      return { ok: true, data: { document: { document_id: `obj_${token}`, revision_id: 1, content: `<title>${n.title}</title>\n${n.title} 的正文，讲的是退款流程。` } } };
    }
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  return calls;
}

const docs = (prefix: string, space: string, n: number, extra: Record<string, Node> = {}) => ({
  ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, { title: `${prefix} 文档 ${i}`, space }])),
  ...extra,
});

beforeEach(() => setKbThrottleForTests(0));
afterEach(async () => {
  setLarkCliForTests(null);
  resetLarkAuthForTests();
  // Give the worker a chance to report results between synchronous database fixtures.
  await setImmediate();
});

const scout = async (app: Awaited<ReturnType<typeof testApp>>, kbIds: string[], spaces: string[] | null = null): Promise<ToolContext> => {
  const r = await createRun(app, { userId: "owner", kind: "kb-scout", spaceId: "personal", title: "test", input: { kbIds } });
  return { userId: "owner", app, runId: r.id, spaceId: "personal", spaces, tools: null, actor: "agent", role: "kb-scout" };
};

describe("feishu knowledge bases: discovery", () => {
  it("keeps every knowledge base and the personal library, samples new ones, marks vanished ones gone and queues the scout", async () => {
    const app = await testApp();
    const state = {
      kbs: [{ id: "kb-a", name: "退款组手册", description: "退款相关的流程与规范" }, { id: "kb-b", name: "行政通知" }],
      nodes: { ...docs("a", "kb-a", 2), b0: { title: "放假安排", space: "kb-b" } },
    };
    fakeLark(state);
    const first = await discoverKnowledgeBases(app);
    expect(first).toMatchObject({ found: 3, added: 3, gone: 0, walked: 3 });
    const a = (await getKb(app, "kb-a"))!;
    expect(a).toMatchObject({ name: "退款组手册", description: "退款相关的流程与规范", spaceType: "team", visibility: "private", status: "new" });
    expect(a.sample?.roots.map((r) => r.title)).toEqual(["a 文档 0", "a 文档 1"]);
    expect(await getKb(app, LIBRARY)).toMatchObject({ name: "我的文档库", spaceType: "my_library" });
    // The scout gets the unsorted ones.
    const runs = await listRuns(app, { kind: "kb-scout" });
    expect(runs).toHaveLength(1);
    expect(runs[0].input.kbIds).toEqual(expect.arrayContaining(["kb-a", "kb-b", LIBRARY]));

    // B is no longer listed: gone, not deleted. An incomplete listing marks nothing.
    state.kbs = state.kbs.slice(0, 1);
    const partial = await discoverKnowledgeBases(app);
    expect(partial.gone).toBe(1);
    expect((await getKb(app, "kb-b"))!.goneAt).toBeTruthy();
    expect((await listKnowledgeBases(app)).map((k) => k.id).sort()).toEqual([LIBRARY, "kb-a"].sort());
    expect((await listKnowledgeBases(app, { status: "gone" })).map((k) => k.id)).toEqual(["kb-b"]);
    state.kbs.push({ id: "kb-b", name: "行政通知" });
    await discoverKnowledgeBases(app);
    expect((await getKb(app, "kb-b"))!.goneAt).toBeNull();
    Object.assign(state, { kbs: [], more: true });
    const truncated = await discoverKnowledgeBases(app);
    expect(truncated.gone).toBe(0);
    expect(truncated.errors.join()).toMatch(/has_more/);
    // The library failing to load does not make it gone.
    Object.assign(state, { kbs: [{ id: "kb-a", name: "退款组手册" }, { id: "kb-b", name: "行政通知" }], more: false, noLibrary: true });
    await discoverKnowledgeBases(app);
    expect((await getKb(app, LIBRARY))!.goneAt).toBeNull();
  });

  it("takes a capped shallow look: top-level titles, the children of the first few only", async () => {
    const app = await testApp();
    const nodes: Record<string, Node> = {};
    for (let i = 0; i < 60; i++) {
      nodes[`r${i}`] = { title: `目录 ${i}`, space: "kb-big" };
      for (let j = 0; j < 20; j++) nodes[`r${i}c${j}`] = { title: `页面 ${i}-${j}`, space: "kb-big", parent: `r${i}` };
    }
    const calls = fakeLark({ kbs: [{ id: "kb-big", name: "大知识库" }], nodes });
    const sample = await walkSample(app, "kb-big");
    expect(sample.roots).toHaveLength(50);
    expect(sample.more).toBe(true);
    expect(sample.roots[0].children).toHaveLength(10);
    expect(sample.roots[0].more).toBe(true);
    expect(sample.roots[5]).toMatchObject({ children: [], more: true });
    expect(calls.filter((c) => c[1] === "+node-list")).toHaveLength(6);
    // The pages read are part of the tree (greyed until captured): one page of top-level nodes, the children of five.
    expect((await one<{ n: number }>(app.db, "select count(*) n from wiki_nodes where wiki_space_id = 'kb-big'"))!.n).toBe(50 + 5 * 20);
  });

  it("does nothing on schedule while lark-cli has no login", async () => {
    const app = await testApp();
    const calls = fakeLark({ kbs: [{ id: "kb-a", name: "A" }], nodes: {}, loggedIn: false });
    expect((await discoverKnowledgeBases(app, { scheduled: true })).skipped).toMatch(/没有本人登录/);
    expect(calls.some((c) => c[1] === "+space-list")).toBe(false);
  });
});

describe("feishu knowledge bases: proposals and decisions", () => {
  it("loads legacy booleans and defaults new libraries to safe", () => {
    expect(testLarkConfig({ config: configSchema.parse({}) }).knowledge.autoApply).toBe("safe");
    expect(testLarkConfig({ config: configSchema.parse({ lark: { knowledge: { autoApply: true } } }) }).knowledge.autoApply).toBe("all");
    expect(testLarkConfig({ config: configSchema.parse({ lark: { knowledge: { autoApply: false } } }) }).knowledge.autoApply).toBe("off");
  });

  it("safe applies maps and ignores, holds creates, records later and reports mixed outcomes; applied decisions can reset", async () => {
    const app = await testApp();
    const ids = ["kb-map", "kb-ignore", "kb-create", "kb-later"];
    fakeLark({ kbs: ids.map((id) => ({ id, name: id })), nodes: Object.assign({}, ...ids.map((id) => docs(id, id, 1))) });
    await discoverKnowledgeBases(app);
    const meta = { by: "kb-scout", runId: null };
    const base = { priority: "normal" as const, level: "normal" as const, reason: "按材料内容判断" };
    expect((await proposeMapping(app, ids[0], { ...base, action: "map", space: "personal" }, meta)).applied).toBe(true);
    expect((await proposeMapping(app, ids[1], { ...base, action: "ignore" }, meta)).applied).toBe(true);
    expect((await proposeMapping(app, ids[2], { ...base, action: "create", newSpace: { id: "new-topic", name: "新领域", kind: "topic", description: "单独整理" } }, meta)).applied).toBe(false);
    expect((await proposeMapping(app, ids[3], { ...base, action: "later" }, meta)).applied).toBe(false);
    expect(await findSpace(app, "new-topic")).toBeNull();
    expect((await getKb(app, ids[3]))?.status).toBe("later");
    await notifyProposals(app, await seqMap(ids, async (id) => (await getKb(app, id))!), null);
    expect((await listNotifications(app, "owner", 1))[0]).toMatchObject({ title: "飞书知识库：已处理 2 个，1 个等你确认", urgency: "later" });
    expect((await listNotifications(app, "owner", 1))[0].body).toMatch(/已应用.*kb-map[\s\S]*待确认.*kb-create/);
    for (const id of ids.slice(0, 2)) {
      expect((await getKb(app, id))?.decidedBy).toBe("agent");
      await kbAction(app, id, { action: "reset" });
      expect(await getKb(app, id)).toMatchObject({ status: "new", proposal: null });
    }
    app.db.close();
  });

  it("lets only the scout propose, for the knowledge bases of its run and the spaces it may write", async () => {
    const app = await testApp();
    testLarkConfig(app).knowledge.autoApply = "off";
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    await createSpace(app, { id: "taken", name: "别的空间" });
    fakeLark({ kbs: [{ id: "kb-a", name: "退款组手册" }, { id: "kb-b", name: "行政通知" }], nodes: docs("a", "kb-a", 1) });
    await discoverKnowledgeBases(app);
    const ctx = await scout(app, ["kb-a"]);
    const map = { kb: "kb-a", action: "map", space: "project-a", priority: "high", level: "focus", reason: "方向里写了退款" };
    expect((await callTool({ ...ctx, role: "assistant" }, "propose_knowledge_mapping", map)).isError).toBe(true);
    expect((await callTool(ctx, "propose_knowledge_mapping", { ...map, kb: "kb-b" })).text).toMatch(/不在本次任务/);
    expect((await callTool(ctx, "propose_knowledge_mapping", { ...map, space: "nowhere" })).isError).toBe(true);
    expect((await callTool({ ...ctx, spaces: ["personal"] }, "propose_knowledge_mapping", map)).isError).toBe(true);
    const create = { kb: "kb-a", action: "create", new_space: { id: "taken", name: "退款", kind: "topic", description: "退款业务" }, reason: "新领域" };
    expect((await callTool(ctx, "propose_knowledge_mapping", create)).text).toMatch(/已经是「别的空间」/);
    expect((await callTool({ ...ctx, spaces: ["personal", "project-a"] }, "propose_knowledge_mapping", { ...create, new_space: { ...create.new_space, id: "refund" } })).text).toMatch(/不能新建空间/);
    expect((await callTool(ctx, "propose_knowledge_mapping", { ...create, new_space: { ...create.new_space, id: "Bad Id" } })).isError).toBe(true);
    const ok = await callTool(ctx, "propose_knowledge_mapping", map);
    expect(ok.isError).toBe(false);
    expect(await getKb(app, "kb-a")).toMatchObject({ status: "proposed", proposal: { action: "map", space: "project-a", priority: "high", level: "focus", by: "kb-scout", runId: ctx.runId } });
    // Nothing applied without the owner.
    expect((await getKb(app, "kb-a"))!.targetSpace).toBeNull();
    expect(await listCrawls(app)).toHaveLength(0);
    const later = await callTool(await scout(app, ["kb-b"]), "propose_knowledge_mapping", { kb: "kb-b", action: "later", reason: "看不出内容" });
    expect(later.text).toMatch(/先放着/);
    expect((await getKb(app, "kb-b"))!.status).toBe("later");
  });

  it("accepting a new-space proposal creates the space, a paused crawl from the top-level nodes and the initial level", async () => {
    const app = await testApp();
    fakeLark({ kbs: [{ id: "kb-a", name: "退款组手册" }], nodes: docs("a", "kb-a", 3) });
    await discoverKnowledgeBases(app);
    await proposeMapping(app, "kb-a", { action: "create", newSpace: { id: "refund", name: "退款业务", kind: "topic", description: "退款流程、规则与排查" }, priority: "normal", level: "reference", reason: "和方向一致" }, { by: "kb-scout", runId: null });
    expect(await findSpace(app, "refund")).toBeNull();
    const r = await kbAction(app, "kb-a", { action: "accept" });
    expect(await findSpace(app, "refund")).toMatchObject({ name: "退款业务", kind: "topic", description: "退款流程、规则与排查" });
    const kb = (await getKb(app, "kb-a"))!;
    expect(kb).toMatchObject({ status: "mapped", targetSpace: "refund", level: "reference", decidedBy: "owner" });
    const crawl = await getCrawl(app, kb.crawlId!);
    expect(crawl).toMatchObject({ status: "paused", spaceId: "refund", wikiSpaceId: "kb-a", skipCaptured: true });
    expect(crawl.queue.map((e) => e.title)).toEqual(["a 文档 0", "a 文档 1", "a 文档 2"]);
    expect("crawl" in r && r.crawl && !("queue" in r.crawl)).toBe(true);
    expect(await one(app.db, "select level, by, status from source_node_levels where space_id = 'refund' and node_key = 'wiki:kb-a'")).toEqual({ level: "reference", by: "owner", status: "confirmed" });
    // Changing the target: the old crawl stops, a new one starts in the new space.
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    await kbAction(app, "kb-a", { action: "map", space: "project-a" });
    expect((await getCrawl(app, crawl.id)).status).toBe("stopped");
    expect((await getCrawl(app, (await getKb(app, "kb-a"))!.crawlId!)).spaceId).toBe("project-a");
    // Ignore and reset.
    await kbAction(app, "kb-a", { action: "ignore" });
    expect(await getKb(app, "kb-a")).toMatchObject({ status: "ignored", crawlId: null });
    await expect(proposeMapping(app, "kb-a", { action: "map", space: "personal", priority: "normal", level: "normal", reason: "x" }, { by: "kb-scout", runId: null })).rejects.toThrow(/本人已经定过/);
    await kbAction(app, "kb-a", { action: "reset" });
    expect(await getKb(app, "kb-a")).toMatchObject({ status: "new", proposal: null });
    await expect(kbAction(app, "kb-a", { action: "map" })).rejects.toThrow(/space/);
    await expect(kbAction(app, "kb-a", { action: "map", space: "nowhere" })).rejects.toThrow(/没有空间/);
  });

  it("with autoApply, a proposal takes effect at once and one notification lists what was done", async () => {
    const app = await testApp();
    testLarkConfig(app).knowledge.autoApply = "all";
    fakeLark({ kbs: [{ id: "kb-a", name: "退款组手册" }, { id: "kb-c", name: "退款排查案例" }], nodes: { ...docs("a", "kb-a", 1), ...docs("c", "kb-c", 1) } });
    await discoverKnowledgeBases(app);
    const ctx = await scout(app, ["kb-a", "kb-c"]);
    const fresh = { id: "refund", name: "退款业务", kind: "topic", description: "退款流程" };
    expect((await callTool(ctx, "propose_knowledge_mapping", { kb: "kb-a", action: "create", new_space: fresh, reason: "退款" })).text).toMatch(/已应用.*refund/);
    // A second knowledge base of the same domain goes to the same new space.
    expect((await callTool(ctx, "propose_knowledge_mapping", { kb: "kb-c", action: "create", new_space: fresh, reason: "同一领域" })).isError).toBe(false);
    expect([(await getKb(app, "kb-a"))!.targetSpace, (await getKb(app, "kb-c"))!.targetSpace]).toEqual(["refund", "refund"]);
    expect(await getKb(app, "kb-a")).toMatchObject({ status: "mapped", decidedBy: "agent" });
    await notifyProposals(app, [(await getKb(app, "kb-a"))!, (await getKb(app, "kb-c"))!], ctx.runId);
    const n = (await listNotifications(app, "owner", 5))[0];
    expect(n).toMatchObject({ title: "飞书知识库：按建议处理了 2 个", link: "#/sources/kb" });
    expect(n.body).toMatch(/退款组手册/);
  });
});

describe("feishu knowledge bases: reading and digesting", () => {
  it("splits the budget by priority, with fixed shares first", () => {
    const kb = (id: string, priority: "high" | "normal" | "low", dailyShare: number | null = null) => ({ id, priority, dailyShare });
    expect(Object.fromEntries(splitBudget([kb("l", "low"), kb("h", "high"), kb("n", "normal")], 30))).toEqual({ h: 15, n: 10, l: 5 });
    expect(Object.fromEntries(splitBudget([kb("h", "high"), kb("l", "low")], 6))).toEqual({ h: 5, l: 1 });
    expect(Object.fromEntries(splitBudget([kb("a", "normal"), kb("b", "normal"), kb("c", "normal")], 2))).toEqual({ a: 1, b: 1, c: 0 });
    expect(Object.fromEntries(splitBudget([kb("f", "low", 8), kb("h", "high"), kb("n", "normal")], 10))).toEqual({ f: 8, h: 2, n: 0 });
    expect(Object.fromEntries(splitBudget([kb("f", "normal", 50)], 10))).toEqual({ f: 10 });
  });

  it("连续跳过本地已有文档和非文档时合并进度，精确停在本批边界，续读仍找出已收录目录的新子页", async () => {
    const app = await testApp(), space = "kb-a", spaceId = "project-a";
    await createSpace(app, { id: spaceId, name: "项目 A", kind: "project" });
    const nodes: Record<string, Node> = {};
    for (let i = 0; i < 121; i++) nodes["n" + i] = { space, title: "节点" + i, type: i === 1 ? "docx" : "sheet" };
    nodes.guide = { space, title: "工作手册" };
    nodes.child = { space, title: "新增说明", parent: "guide" };
    const calls = fakeLark({ kbs: [{ id: space, name: "项目手册" }], nodes });
    await discoverKnowledgeBases(app);
    for (const token of ["n1", "guide"]) await importLarkDocument(app, spaceId, ORIGIN + "/wiki/" + token, { depth: 0 });
    const { id } = await startSpaceCrawl(app, { spaceId, wikiSpaceId: space, batch: 1, title: "项目手册", origin: ORIGIN, by: "lark-knowledge" });
    calls.length = 0;
    await continueCrawl(app, id, { background: false });
    const writes = vi.spyOn(db, "run");
    try {
      const part = await crawlLoop(app, id);
      expect(part).toMatchObject({ status: "paused", known: 1, skipped: 119, read: 0, failed: 0 });
      expect(part.queue.map(e => e.node?.nodeToken)).toEqual(["n120", "guide"]);
      expect((await getCrawl(app, id)).queue).toEqual(part.queue);
      expect(calls).toHaveLength(0);
      const saved = writes.mock.calls.filter(([, , key]) => key === "lark_wiki_crawl/" + id);
      expect(saved.length).toBeGreaterThan(0);
      expect(saved.length).toBeLessThan(120);
    } finally { writes.mockRestore(); }
    await continueCrawl(app, id, { background: false });
    expect(await crawlLoop(app, id)).toMatchObject({ status: "done", known: 2, skipped: 120, read: 1, failed: 0, queue: [] });
    expect(calls.filter(x => x[1] === "+fetch")).toHaveLength(1);
  });

  it("合并本地进度时有人停止，不用手中的旧队列重开任务", async () => {
    const app = await testApp(), space = "kb-a", spaceId = "project-a";
    await createSpace(app, { id: spaceId, name: "项目 A", kind: "project" });
    const calls = fakeLark({ kbs: [{ id: space, name: "项目手册" }], nodes: {
      cover: { space, type: "sheet", title: "目录" }, guide: { space, title: "已收录" }, next: { space, title: "后续页" },
    } });
    const { id } = await startSpaceCrawl(app, { spaceId, wikiSpaceId: space, batch: 2, title: "项目手册", origin: ORIGIN });
    calls.length = 0;
    await continueCrawl(app, id, { background: false });
    const lookup = vi.spyOn(documentAccess, "wikiPageCaptured").mockImplementationOnce(async () => {
      await stopCrawl(app, id);
      return true;
    });
    try {
      expect((await crawlLoop(app, id)).status).toBe("stopped");
      expect((await getCrawl(app, id)).status).toBe("stopped");
      expect(calls).toHaveLength(0);
    } finally { lookup.mockRestore(); }
  });

  it("目录分到其他空间后，整库续读跳过该空间的原文，也能发现它下面的新页", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
    const space = "kb-a";
    const calls = fakeLark({ kbs: [{ id: space, name: "项目手册" }], nodes: {
      guide: { space, title: "使用说明" },
      detail: { space, title: "订单", parent: "guide" },
      extra: { space, title: "订单变更", parent: "detail" },
    } });
    await discoverKnowledgeBases(app);
    await kbAction(app, space, { action: "map", space: "project-a" });
    await setDirHome(app, "guide", "project-b");
    for (const token of ["guide", "detail"]) {
      await importLarkDocument(app, "project-a", `${ORIGIN}/wiki/${token}`, { depth: 0 });
    }
    calls.length = 0;
    const result = await readKnowledgeDaily(app, { limit: 5 });
    expect(result.results[0]).toMatchObject({ known: 2, read: 1, failed: 0, done: true });
    expect(calls.filter(c => c[1] === "+fetch")).toHaveLength(1);
    const stored = await all(app.db, "select space_id from sources where kind = 'doc' and deleted_at is null");
    expect(stored.map(s => s.space_id)).toEqual(["project-b", "project-b", "project-b"]);
  });

  it("reads each knowledge base's share, passes over pages the space has, gives a finished one's share to the others; what was read waits for the digest", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    await createSpace(app, { id: "refund", name: "退款业务", kind: "topic" });
    const nodes = { ...docs("a", "kb-a", 8, { s0: { title: "表格", space: "kb-a", type: "sheet" } }), ...docs("b", "kb-b", 1) };
    const calls = fakeLark({ kbs: [{ id: "kb-a", name: "项目 A 手册" }, { id: "kb-b", name: "退款小库" }], nodes });
    await discoverKnowledgeBases(app);
    // One page of A is already in the space (read from a chat link): not read again.
    await importLarkDocument(app, "project-a", `${ORIGIN}/wiki/a0`, { depth: 0 });
    await kbAction(app, "kb-a", { action: "map", space: "project-a", priority: "normal" });
    await kbAction(app, "kb-b", { action: "map", space: "refund", priority: "normal" });
    const fetches = () => calls.filter((c) => c[1] === "+fetch").length;
    const before = fetches();
    const r = await readKnowledgeDaily(app, { limit: 6 });
    // 3 + 3; B has one page, its other two go to A.
    expect(r.read).toBe(6);
    expect(fetches() - before).toBe(6);
    const a = r.results.filter((x) => x.kb === "kb-a");
    expect(a.reduce((n, x) => n + x.read, 0)).toBe(5);
    expect(a[0]).toMatchObject({ known: 1, share: 3 });
    expect(r.results.find((x) => x.kb === "kb-b")).toMatchObject({ read: 1, done: true });
    expect(await all(app.db, "select id from sources where space_id = 'project-a' and kind = 'doc'")).toHaveLength(6);
    expect((await listKnowledgeBases(app)).find((k) => k.id === "kb-a")!.progress).toMatchObject({ read: 5, known: 1 });
    expect(await readsSince(app, "2000-01-01")).toBe("从飞书知识库读了 6 篇（项目 A 5 篇、退款业务 1 篇）");
    // Read, searchable, not handed to understanding yet.
    expect(await listRuns(app, { kind: "ingest" })).toHaveLength(0);
    expect((await listKnowledgeBases(app)).find((k) => k.id === "kb-a")!.progress.pending).toBe(5);
    expect((await knowledgeOverview(app)).digest).toMatchObject({ pending: 6, budget: 30 });
    // The nightly digest: its budget split across the knowledge bases, the usual ingest runs, one per space.
    const night = await digestPending(app, { scheduled: true, limit: 4 });
    expect(night).toMatchObject({ by: "nightly", handed: 4, left: 2 });
    const ingest = await listRuns(app, { kind: "ingest" });
    expect(ingest.map((x) => x.spaceId).sort()).toEqual(["project-a", "refund"]);
    expect(String(ingest[0].input.note)).toMatch(/^飞书知识库/);
    expect(ingest.reduce((n, x) => n + (x.input.sourceIds as string[]).length, 0)).toBe(4);
    // Reading does not wait for understanding: the rest is read; a paused knowledge base is left alone.
    await kbAction(app, "kb-b", { action: "pause" });
    const next = await readKnowledgeDaily(app, { limit: 6 });
    expect(next.results.every((x) => x.kb === "kb-a")).toBe(true);
    expect(next.read).toBe(2);
    expect((await listKnowledgeBases(app)).find((k) => k.id === "kb-a")!.progress.crawl).toMatchObject({ status: "done", queued: 0 });
    // The digest does: a space whose earlier hand-over is still queued gets no more that night.
    const waits = await digestPending(app, { scheduled: true });
    expect(waits).toMatchObject({ handed: 0, left: 4, waiting: ["project-a"] });
    // Asked for by the owner, everything goes, one knowledge base or all.
    const asked = await kbAction(app, "kb-a", { action: "digest" });
    expect("digest" in asked && asked.digest).toMatchObject({ by: "owner", handed: 4, left: 0 });
    expect((await one<{ n: number }>(app.db, "select count(*) n from lark_kb_pending"))!.n).toBe(0);
    const handed = (await listRuns(app, { kind: "ingest" })).flatMap((x) => x.input.sourceIds as string[]);
    expect(new Set(handed).size).toBe(8);
  });

  it("the nightly task reads a batch and hands the night's share to understanding; digestDocs 0 leaves it to the owner", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    fakeLark({ kbs: [{ id: "kb-a", name: "项目 A 手册" }], nodes: docs("a", "kb-a", 5) });
    await discoverKnowledgeBases(app);
    await kbAction(app, "kb-a", { action: "map", space: "project-a" });
    testLarkConfig(app).knowledge = { ...testLarkConfig(app).knowledge, dailyDocs: 2 };
    const first = await knowledgeNightly(app);
    expect(first.read).toMatchObject({ read: 2 });
    expect(first.digest).toMatchObject({ handed: 2, left: 0 });
    await run(app.db, "update runs set status = 'done' where kind = 'ingest'");
    testLarkConfig(app).knowledge = { ...testLarkConfig(app).knowledge, digestDocs: 0 };
    const second = await knowledgeNightly(app);
    expect(second.read).toMatchObject({ read: 2 });
    expect(second.digest).toMatchObject({ handed: 0, left: 2 });
  });

  it("steady reading: a few docs every few minutes, shared by what each has had; the nightly task then only digests", async () => {
    const kb = (id: string, priority: "high" | "normal" | "low", dailyShare: number | null = null) => ({ id, priority, dailyShare });
    // One doc goes to the least served for its weight; a fixed share is the most for a day.
    expect(Object.fromEntries(pickForPace([kb("n", "normal"), kb("h", "high")], new Map(), 1))).toEqual({ h: 1 });
    expect(Object.fromEntries(pickForPace([kb("n", "normal"), kb("h", "high")], new Map([["h", 3]]), 1))).toEqual({ n: 1 });
    expect(Object.fromEntries(pickForPace([kb("n", "normal"), kb("h", "high")], new Map(), 5))).toEqual({ h: 3, n: 2 });
    expect(Object.fromEntries(pickForPace([kb("f", "high", 1), kb("l", "low")], new Map([["f", 1]]), 2))).toEqual({ l: 2 });

    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    await createSpace(app, { id: "refund", name: "退款业务", kind: "topic" });
    fakeLark({ kbs: [{ id: "kb-a", name: "项目 A 手册" }, { id: "kb-b", name: "退款小库" }], nodes: { ...docs("a", "kb-a", 6), ...docs("b", "kb-b", 1) } });
    await discoverKnowledgeBases(app);
    await kbAction(app, "kb-a", { action: "map", space: "project-a" });
    await kbAction(app, "kb-b", { action: "map", space: "refund" });
    const t0 = Date.now();
    // Nightly mode: the ticker does nothing.
    expect(await tickKnowledgePace(app, t0)).toBeNull();
    testLarkConfig(app).knowledge = { ...testLarkConfig(app).knowledge, readMode: "steady", steady: { minutes: 5, docs: 2 } };
    const first = await tickKnowledgePace(app, t0);
    expect(first!.read).toBe(2);
    expect(first!.results.map((x) => x.kb).sort()).toEqual(["kb-a", "kb-b"]);
    // Not before the interval is over.
    expect(await tickKnowledgePace(app, t0 + 60_000)).toBeNull();
    // B is read to the end: its part goes to A.
    const second = await tickKnowledgePace(app, t0 + 5 * 60_000);
    expect(second!.read).toBe(2);
    expect(second!.results.filter((x) => x.read).every((x) => x.kb === "kb-a")).toBe(true);
    expect(await listRuns(app, { kind: "ingest" })).toHaveLength(0);
    // The nightly task reads nothing more and hands over what waits.
    const night = await knowledgeNightly(app);
    expect(night.read).toBeNull();
    expect(night.digest).toMatchObject({ handed: 4, left: 0 });
    expect((await knowledgeOverview(app)).reading.day).toBe(4);
  });

  it("keeps each page that could not be read with the reason until it is read, and queues them again when asked", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const state = { kbs: [{ id: "kb-a", name: "项目 A 手册" }], nodes: docs("a", "kb-a", 4), fail: { a1: "api unknown 3380004 No permission to operate on this document", a2: "something odd" } as Record<string, string> };
    fakeLark(state);
    await discoverKnowledgeBases(app);
    await kbAction(app, "kb-a", { action: "map", space: "project-a" });
    const r = await readKnowledgeDaily(app, { limit: 10 });
    expect(r.results[0]).toMatchObject({ read: 2, failed: 2, done: true });
    const kb = async () => (await listKnowledgeBases(app)).find((k) => k.id === "kb-a")!;
    expect((await kb()).progress.missing).toEqual({ total: 2, queued: 0, retryable: 2, kinds: { permission: 1, other: 1 } });
    const f = await listFailures(app, "kb-a");
    expect(f.total).toBe(2);
    expect(f.rows.find((x) => x.title === "a 文档 1")).toMatchObject({ kind: "permission", tries: 1, queued: false, url: expect.stringContaining("/wiki/a1") });
    expect(f.kinds.find((x) => x.kind === "permission")).toMatchObject({ label: "你没有阅读权限", count: 1, retry: true });
    // One of them can be read now: both are queued again at the head, the finished crawl opens.
    delete state.fail.a2;
    const again = await kbAction(app, "kb-a", { action: "retry" });
    expect("retry" in again && again.retry).toMatchObject({ requeued: 2 });
    expect((await kb()).progress).toMatchObject({ missing: { total: 2, queued: 2 }, crawl: { status: "paused", queued: 2 } });
    // Asked twice, nothing is queued twice.
    expect((await retryFailures(app, {})).requeued).toBe(0);
    const second = await readKnowledgeDaily(app, { limit: 10 });
    expect(second.results[0]).toMatchObject({ read: 1, failed: 1, done: true });
    expect((await kb()).progress.missing).toEqual({ total: 1, queued: 0, retryable: 1, kinds: { permission: 1 } });
    expect((await listFailures(app, "kb-a")).rows[0]).toMatchObject({ title: "a 文档 1", tries: 2, queued: false });
    expect((await knowledgeOverview(app)).missing).toEqual({ total: 1, queued: 0, retryable: 1 });
    // Not read any more: nothing is owed.
    await kbAction(app, "kb-a", { action: "ignore" });
    expect((await one<{ n: number }>(app.db, "select count(*) n from lark_kb_failures"))!.n).toBe(0);
  });

  it("a lost login pauses the reading with the page still queued, and failures from before reasons were kept get their rows once", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const state = { kbs: [{ id: "kb-a", name: "项目 A 手册" }], nodes: docs("a", "kb-a", 3), fail: { a1: "authentication token_missing need_user_authorization" } as Record<string, string> };
    fakeLark(state);
    await discoverKnowledgeBases(app);
    await kbAction(app, "kb-a", { action: "map", space: "project-a" });
    const r = await readKnowledgeDaily(app, { limit: 10 });
    expect(r.skipped).toMatch(/token_missing/);
    const kb = async () => (await listKnowledgeBases(app)).find((k) => k.id === "kb-a")!;
    expect((await kb()).progress).toMatchObject({ read: 1, missing: null, crawl: { status: "paused", queued: 2 } });
    expect((await kb()).progress.crawl!.halted).toMatch(/token_missing/);
    // An old crawl: a page failed, was dropped from the queue, and only the crawl's error list says why.
    state.fail = { a1: "api unknown 3380004 No permission to operate on this document" };
    await readKnowledgeDaily(app, { limit: 10 });
    expect((await kb()).progress.missing).toMatchObject({ total: 1 });
    const id = (await kb()).crawlId!;
    await run(app.db, "delete from lark_kb_failures");
    const old = await getCrawl(app, id);
    delete old.tracked;
    await run(app.db, "update kv set value = ? where key = ?", JSON.stringify(old), "lark_wiki_crawl/" + id);
    expect(await backfillFailures(app)).toBe(1);
    expect((await listFailures(app, "kb-a")).rows[0]).toMatchObject({ title: "a 文档 1", kind: "permission" });
    expect((await getCrawl(app, id)).tracked).toBe(true);
    expect(await backfillFailures(app)).toBe(0);
  });

  it("gives every page of a knowledge base its initial level, and only-searchable pages are not digested", async () => {
    const app = await testApp();
    await createSpace(app, { id: "archive", name: "历史资料", kind: "topic" });
    fakeLark({ kbs: [{ id: "kb-h", name: "历史周报" }], nodes: docs("h", "kb-h", 3) });
    await discoverKnowledgeBases(app);
    await kbAction(app, "kb-h", { action: "map", space: "archive", level: "reference" });
    await readKnowledgeDaily(app, { limit: 3 });
    await digestPending(app);
    const rows = await all<{ node_level: string; node_level_by: string }>(app.db, "select node_level, node_level_by from sources where space_id = 'archive'");
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.node_level === "reference" && r.node_level_by === "owner")).toBe(true);
    expect(await listRuns(app, { kind: "ingest" })).toHaveLength(0);
  });
});

describe("feishu knowledge bases: peer commands", () => {
  it("check their arguments and write only omem's own data", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    fakeLark({ kbs: [{ id: "kb-a", name: "项目 A 手册" }], nodes: docs("a", "kb-a", 2) });
    await discoverKnowledgeBases(app);
    const call = (name: string, args?: unknown) => runPeerCommand(app, name, args) as Promise<any>;
    await expect(call("lark-kb-map", { kb: "../x", action: "accept" })).rejects.toThrow(/kb/);
    await expect(call("lark-kb-map", { kb: "kb-a", action: "delete" })).rejects.toThrow(/action/);
    await expect(call("lark-kb-map", { kb: "kb-a", action: "map" })).rejects.toThrow(/space/);
    await expect(call("lark-kb-map", { kb: "kb-a", action: "accept" })).rejects.toThrow(/还没有建议/);
    await expect(call("lark-kb-read", { kb: "kb-a" })).rejects.toThrow(/还没有归入/);
    await expect(call("lark-kb-read", { limit: 0 })).rejects.toThrow(/limit/);
    await expect(call("lark-kb-list", { status: "whatever" })).rejects.toThrow(/status/);
    const mapped = await call("lark-kb-map", { kb: "kb-a", action: "map", space: "project-a", priority: "high", daily_share: 4 });
    expect(mapped.kb).toMatchObject({ status: "mapped", target: "project-a", priority: "high" });
    expect(mapped.crawl.queued).toBe(2);
    const list = await call("lark-kb-list", { status: "mapped" });
    expect(list.total).toBe(1);
    expect(list.kbs[0]).toMatchObject({ id: "kb-a", dailyShare: 4, progress: { read: 0 } });
    expect(list.counts.mapped).toBe(1);
    expect(list.discovery.last.found).toBe(2);
  });
});
