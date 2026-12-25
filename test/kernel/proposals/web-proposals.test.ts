/// <reference path="../../../web/src/env.d.ts" />
import Fastify, { type FastifyInstance } from "fastify";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { HttpError } from "../../../src/core/util.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { registerWorkRoutes } from "../../../src/context/items/work/work-http.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { registerProposalRoutes } from "../../../src/kernel/proposals/http.ts";
import { submitProposal } from "../../../src/kernel/proposals/service.ts";
import { testApp } from "../../helpers.ts";

// The web client uses bundler resolution and imports a .vue type; the root test project uses NodeNext.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const web: any = await import("../../../web/src/modules/improve/lib/" + "proposals.ts");

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(async () => { for (const app of apps.splice(0)) app.db.close(); await setImmediate(); });

type Ref = { kind: string; id: string };
const waiting = (ref: Ref, extra: Record<string, unknown> = {}) =>
  ({ ref, title: `提议 ${ref.id}`, label: "种类", createdAt: "2026-12-10T08:00:00.000Z", version: "v1", askId: null, expiresAt: null, ...extra });
const row = (id: string, via: string, extra: Record<string, unknown> = {}) =>
  ({ id, via, label: "提问", title: id, href: "#/work", createdAt: "2026-12-09T08:00:00.000Z", ...extra });

describe("统一提议的网页呈现（web/src/modules/improve/lib/proposals.ts）", () => {
  it("详情地址：proposal、ask、version 各自编码，种类到第一个冒号为止，旧卡的凭据原样带着", () => {
    const ref = { kind: "skill.share", id: "pp:a/b" };
    const href = web.proposalHref(ref, { ask: "ask 1", version: "v&2" });
    expect(href).toBe("#/evolution?proposal=skill.share%3App%3Aa%2Fb&ask=ask%201&version=v%262");
    const q = new URLSearchParams(href.split("?")[1]);
    expect(web.parseProposalParam(q.get("proposal"))).toEqual(ref);
    expect([q.get("ask"), q.get("version")]).toEqual(["ask 1", "v&2"]);
    expect(web.proposalHref(ref)).toBe("#/evolution?proposal=skill.share%3App%3Aa%2Fb");
    expect(["", ":x", "kind:", 3, null].map(web.parseProposalParam)).toEqual([null, null, null, null, null]);
    expect(web.detailPath(ref, { ask: "a1", version: "v1" })).toBe("/api/proposals/skill.share/pp%3Aa%2Fb?ask=a1&version=v1");
  });

  it("同一 ProposalRef 只出一行、只计一次：事项更新行、绑在提议上的提问、统一列表三处合一", () => {
    const item = { kind: "item.update", id: "ip1" }, share = { kind: "skill.share", id: "pp1" }, kernel = { kind: "memory.promote", id: "p1" };
    const pending = [
      row("item-update:ip1", "item-update", { label: "更新", proposal: item, lineTitle: "交付线" }),
      row("ask:a-share", "ask", { askId: "a-share" }),
      row("ask:a-kernel", "ask", { askId: "a-kernel" }),
      row("ask:a-plain", "ask", { askId: "a-plain" }),
      row("metric:m1", "metric", { label: "指标" }),
      row("stage:s1", "stage"),
    ];
    const proposals = [waiting(item), waiting(share, { askId: "a-share" }), waiting(kernel, { askId: "a-kernel" }), waiting({ kind: "distill.nomination", id: "n1" })];
    const m = web.mergeWaiting(pending, proposals);
    const keys = m.elsewhere.map((r: { key: string }) => r.key);
    expect(keys.filter((k: string) => k.includes(":")).sort()).toEqual(["distill.nomination:n1", "item.update:ip1", "memory.promote:p1", "metric:m1", "skill.share:pp1"]);
    expect(new Set(keys).size).toBe(keys.length);
    // Questions bound to a proposal leave the question list; the plain one stays.
    expect([...m.asks].sort()).toEqual(["a-kernel", "a-share"]);
    // a-plain, metric, stage + four proposals.
    expect(m.total).toBe(3 + 4);
    const itemRow = m.elsewhere.find((r: { key: string }) => r.key === "item.update:ip1");
    expect(itemRow).toMatchObject({ href: "#/evolution?proposal=item.update%3Aip1", proposal: item, lineTitle: "交付线" });
    // Without the unified data the page is as before: the item update still shows once, under its own page.
    expect(web.mergeWaiting(pending, []).total).toBe(pending.length);
  });

  it("档案提议逐条列出时，pending 里的汇总行不再另计", () => {
    const pending = [row("profile:pending", "profile", { label: "档案", count: 2 }), row("ask:x", "ask", { askId: "x" })];
    const listed = web.mergeWaiting(pending, [waiting({ kind: "profile.change", id: "a" }), waiting({ kind: "profile.change", id: "b" })]);
    expect(listed.total).toBe(3);
    expect(listed.elsewhere.map((r: { key: string }) => r.key).sort()).toEqual(["profile.change:a", "profile.change:b"]);
    expect(web.mergeWaiting(pending, []).elsewhere.map((r: { key: string }) => r.key)).toEqual(["profile:pending"]);
  });

  it("对照：只有新内容是新建，设置按行、正文按段，期限读法", () => {
    const [added, settings, text] = web.diffFiles([
      { label: "追加进展", before: null, after: "接口已交付" },
      { label: "工具和技能设置", before: JSON.stringify({ tools: ["a"] }), after: JSON.stringify({ tools: ["a", "b"] }) },
      { label: "提示词", before: "第一段\n\n第二段", after: "第一段\n\n改过的第二段" },
    ]);
    expect(added).toMatchObject({ status: "added", counts: { added: 1, removed: 0 } });
    expect(settings).toMatchObject({ status: "changed", format: "text" });
    expect(settings.blocks.filter((b: { kind: string }) => b.kind === "add").map((b: { text: string }) => b.text.trim())).toContain("\"b\"");
    expect(text).toMatchObject({ status: "changed", format: "md", counts: { removed: 1, added: 1 } });
    expect(text.blocks.map((b: { kind: string }) => b.kind)).toEqual(["same", "del", "add"]);
    const now = Date.parse("2026-12-10T00:00:00Z");
    expect(web.deadline({ state: "pending", expiresAt: "2026-12-15T01:00:00Z", undoUntil: null }, now)).toEqual({ text: "5 天后过期", tone: "" });
    expect(web.deadline({ state: "pending", expiresAt: "2026-12-09T00:00:00Z", undoUntil: null }, now)?.tone).toBe("warn");
    // The undo window is told only to someone the server offers undo.
    expect(web.deadline({ state: "applied", expiresAt: null, undoUntil: "2026-12-12T01:00:00Z" }, now, true)?.text).toBe("还能撤销 2 天");
    expect(web.deadline({ state: "applied", expiresAt: null, undoUntil: "2026-12-12T01:00:00Z" }, now)).toBeNull();
    expect(web.deadline({ state: "expired", expiresAt: "2026-12-01T00:00:00Z", undoUntil: null }, now)).toBeNull();
  });
});

describe("工作页“需要你处理”与统一提议合并（真实接口）", () => {
  async function setup() {
    const app = await testApp(); apps.push(app);
    await createSpace(app, { id: "project-a", name: "项目 A" });
    for (const [id, name] of [["writer", "小王"], ["lead", "小林"]]) await createUser(app, { id, name });
    await addMember(app, "project-a", "writer", "editor");
    await addMember(app, "project-a", "lead", "manager");
    const server = Fastify();
    server.addHook("onRequest", async req => { (req as { userId?: string }).userId = String(req.headers["x-user"]); });
    server.setErrorHandler((error: Error, _req, reply) => { reply.status(error instanceof HttpError ? error.status : 500).send({ error: error.message }); });
    registerWorkRoutes(server, app, req => String(req.headers["x-user"]));
    registerProposalRoutes(server, app);
    return { app, server };
  }
  const as = (server: FastifyInstance, user: string) => async <T>(url: string, body?: unknown): Promise<T> => {
    const r = await server.inject({ method: body === undefined ? "GET" : "POST", url, headers: { "x-user": user }, ...(body === undefined ? {} : { payload: body as object }) });
    if (r.statusCode >= 400) throw Object.assign(new Error(r.json().error), { status: r.statusCode });
    return r.json() as T;
  };

  it("事项更新和记忆晋升的提问在“在别的页面等你确认”各出一次、各计一次，采纳后刷新移除；/api/pending 与 /api/work 的 pending 同源", async () => {
    const { app, server } = await setup();
    try {
      // 小林's own item gets an update proposal; 小王 offers a memory of his to 小林's space.
      const item = await upsertItem(app, undefined, { userId: "lead", spaceId: "project-a", title: "交付接口" });
      const doc = await upsertSource(app, { spaceId: "project-a", kind: "note", uri: "note:progress", title: "接口进展", text: "接口已交付" });
      const ctx: ToolContext = { app, userId: "lead", runId: null, spaceId: "project-a", spaces: ["project-a"], actor: "user", tools: null };
      const proposed = await callTool(ctx, "propose_item_update", { item_id: item.id, note: "接口已交付", source_refs: [`src:${doc.id}#L1-L1`] });
      expect(proposed.isError, proposed.text).toBe(false);
      const updateId = /提案 (ip\w+)/.exec(proposed.text)![1];
      const mem = await remember(app, { spaceId: personalSpaceId("writer"), kind: "preference", subject: "答复习惯", content: "答复先写结论，再列依据。", userId: "writer", agent: "assistant", createdBy: "user" });
      const promoted = await submitProposal(app, { userId: "writer", runId: null }, { kind: "memory.promote",
        input: { source: `mem:${mem.id}`, to: { level: "space", spaceId: "project-a" }, content: { kind: "agreement", subject: "评审答复", content: "团队评审答复先写结论，再列依据。", sourceRefs: [], excerpt: { start: 0, end: mem.content.length } } } });

      const get = as(server, "lead");
      type Work = { pending: { id: string; via: string; askId?: string; proposal?: Ref }[]; waiting: { total: number; asks: { id: string; handler?: string | null }[] } };
      const work = await get<Work>("/api/work");
      // Same source: the page reads /api/work, whose pending is GET /api/pending's.
      expect(await get("/api/pending")).toEqual(work.pending);
      const card = work.waiting.asks.find((a) => a.handler === "proposal-decide");
      expect(card).toBeTruthy();
      expect(work.pending.some((p) => p.proposal?.id === updateId)).toBe(true);
      // Before the merge the memory promotion is a question and the update a row: two entries, as the server counts.
      const before = work.waiting.total;

      const proposals = await web.loadWaitingProposals(get);
      expect(proposals.map((p: { ref: Ref }) => `${p.ref.kind}:${p.ref.id}`).sort()).toEqual([`item.update:${updateId}`, `memory.promote:${promoted.ref.id}`]);
      expect(proposals.find((p: { ref: Ref }) => p.ref.kind === "memory.promote").askId).toBe(card!.id);
      const merged = web.mergeWaiting(work.pending, proposals);
      const shown = merged.elsewhere.filter((r: { proposal?: Ref }) => r.proposal).map((r: { key: string }) => r.key);
      expect(shown.sort()).toEqual([`item.update:${updateId}`, `memory.promote:${promoted.ref.id}`]);
      expect([...merged.asks]).toEqual([card!.id]);
      expect(merged.total).toBe(before);
      expect(merged.elsewhere.every((r: { href: string; proposal?: Ref }) => !r.proposal || r.href.startsWith("#/evolution?proposal="))).toBe(true);
      // The old card's question bridges to the same record (web/src/modules/asks/views/UiItem.vue).
      expect(await web.findProposalByAsk(get, card!.id)).toEqual({ ref: promoted.ref, version: promoted.version });

      // Adopted from the unified detail (the same decide call it makes), then read again: gone from both.
      for (const p of proposals) {
        const detail = await get<{ proposal: { version: string }; review?: { askId: string } }>(web.detailPath(p.ref));
        await get(`/api/proposals/${p.ref.kind}/${p.ref.id}/decide`, { version: detail.proposal.version, ...(detail.review ? { askId: detail.review.askId } : {}), action: "adopt", note: "" });
      }
      const after = await get<Work>("/api/work");
      expect(await get("/api/pending")).toEqual(after.pending);
      const again = web.mergeWaiting(after.pending, await web.loadWaitingProposals(get));
      expect(again.elsewhere.filter((r: { proposal?: Ref }) => r.proposal)).toEqual([]);
      expect(again.total).toBe(after.waiting.total);
      expect(after.waiting.asks.some((a) => a.id === card!.id)).toBe(false);
    } finally { await server.close(); }
  });

  it("带旧提问或旧版本的详情地址返回 409，不换成新版本", async () => {
    const { app, server } = await setup();
    try {
      const mem = await remember(app, { spaceId: personalSpaceId("writer"), kind: "preference", subject: "答复习惯", content: "答复先写结论，再列依据。", userId: "writer", agent: "assistant", createdBy: "user" });
      const p = await submitProposal(app, { userId: "writer", runId: null }, { kind: "memory.promote",
        input: { source: `mem:${mem.id}`, to: { level: "space", spaceId: "project-a" }, content: { kind: "agreement", subject: "评审答复", content: "团队评审答复先写结论，再列依据。", sourceRefs: [], excerpt: { start: 0, end: mem.content.length } } } });
      const get = as(server, "lead");
      const detail = await get<{ review: { askId: string } }>(web.detailPath(p.ref));
      expect((await get<{ proposal: { version: string } }>(web.detailPath(p.ref, { ask: detail.review.askId, version: p.version }))).proposal.version).toBe(p.version);
      await expect(get(web.detailPath(p.ref, { ask: detail.review.askId, version: "old" }))).rejects.toMatchObject({ status: 409 });
      await expect(get(web.detailPath(p.ref, { ask: "other-ask", version: p.version }))).rejects.toMatchObject({ status: 409 });
    } finally { await server.close(); }
  });
});
