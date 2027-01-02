import { seqFilter, seqMap } from "../../../src/core/seq.ts";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run, tx } from "../../../src/core/db.ts";
import { createSpace, deleteSpace, getSpace, spaceContent } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { remember, retract } from "../../../src/context/memory/store.ts";
import { closeReadProcess, readProcess, SearchTimeout } from "../../../src/context/search/read-process.ts";
import type { ScanLinesResult } from "../../../src/context/search/scan-lines.ts";
import { resolveDesignSources } from "../../../src/loops/designs/assess.ts";
import { setDocPublicityForTests, syncDocPublic, syncMemberDocAccess } from "../../../src/adapters/channels/lark/auth/lark-readers-sync.ts";
import { storeConnection } from "../../../src/kernel/identity/vault.ts";
import { setAuthFetchForTests } from "../../../src/kernel/identity/connections/providers.ts";
import { queryPlan, sqlitePlan } from "../../db-backends.ts";
import { mysqlMode } from "../../test-database.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function setup() {
  const app = await testApp();
  apps.push(app);
  const ctx: ToolContext = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" };
  return { app, ctx };
}
afterEach(() => {
  vi.restoreAllMocks();
  setDocPublicityForTests(null);
  setAuthFetchForTests(null);
  for (const app of apps.splice(0)) { closeReadProcess(app); app.db.close(); }
});

it("scans committed source text in the read process and keeps line, context and memory results", async () => {
  const { app, ctx } = await setup();
  const source = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "scan.md", title: "示例", text: "开头\nRefund one\n补充\nREFUND two", meta: { date: "2026-12-01" } });
  const memory = await remember(app, { spaceId: "personal", kind: "fact", content: "退款审核后才能退回款项。" });
  const reader = readProcess(app), request = vi.spyOn(reader, "request");
  const result = await callTool(ctx, "scan", { terms: ["refund", "退款"], source_kind: "note", since: "2026-11-01", until: "2026-12-05", context: 1, limit: 1 });
  expect(result.isError).toBe(false);
  expect(result.text).toContain("1 个材料共 2 行命中，显示前 1 行");
  expect(result.text).toContain(source.id);
  expect(result.text).toContain("L2: 开头 ⏎ Refund one ⏎ 补充");
  expect(result.text).not.toContain("REFUND two");
  expect(result.text).toContain(memory.id);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "scan-lines", stage: "scan", params: ["personal", "note", "2026-11-01", "2026-12-05", "refund", "退款"] }), 60_000);
  expect(await request.mock.results[0].value).toMatchObject({ rows: [{ matchCount: 2, matched: [1] }] });
  expect(reader.pids).toHaveLength(1);
});

it("counts every matching line but returns only the requested matches and context from the read process", async () => {
  const { app, ctx } = await setup();
  const filler = Array.from({ length: 5000 }, (_, i) => `普通消息 ${i}`);
  filler[2500] = "这里提到退款";
  const big = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_demo", title: "示例群", text: filler.join("\n") });
  const reader = readProcess(app), request = vi.spyOn(reader, "request");
  const result = await callTool(ctx, "scan", { terms: ["退款"], context: 1 });
  expect(result.text).toContain(big.id);
  expect(result.text).toContain("L2501: 普通消息 2499 ⏎ 这里提到退款 ⏎ 普通消息 2501");
  const { rows } = await request.mock.results[0].value as ScanLinesResult;
  expect(rows).toHaveLength(1);
  expect(rows[0].text).toBeUndefined();
  expect(rows[0].matched).toEqual([2500]);
  expect(Object.keys(rows[0].snippets!).map(Number)).toEqual([2499, 2500, 2501]);
  // Unfiltered sources share the display limit even when the last one only contributes to totals.
  request.mockClear();
  for (const [date, text] of [
    ["2026-02-01", "第二份\n退款 ReFuNd\n退款\n尾行"],
    ["2026-01-01", "第一份\nREFUND"],
    ["2026-03-01", "第三份退款"],
  ]) await upsertSource(app, { spaceId: "personal", kind: "note", uri: date, title: "示例", text, meta: { date } });
  const limited = await callTool(ctx, "scan", { terms: ["退款", "ReFund"], source_kind: "note", context: 1, limit: 2 });
  expect(limited.text).toContain("3 个材料共 4 行命中，显示前 2 行");
  expect(limited.text).toContain("（2026-01-01，1 处）\nL2: 第一份 ⏎ REFUND");
  expect(limited.text).toContain("（2026-02-01，2 处）\nL2: 第二份 ⏎ 退款 ReFuNd ⏎ 退款");
  expect(limited.text).not.toContain("第三份");
  expect(await request.mock.results[0].value).toMatchObject({
    rows: [{ matched: [1] }, { matched: [1] }], omittedSources: 1, omittedHits: 1,
  });
  expect((await callTool(ctx, "scan", { terms: ["无此词", "UnKnOwN"] })).text).toBe("0 个材料共 0 行命中；有效记忆 0 条。");
  // 要得比上限多就按上限给，不退回去让助手重来。
  await upsertSource(app, { spaceId: "personal", kind: "note", uri: "many", title: "示例", text: Array.from({ length: 450 }, (_, i) => `盘点 ${i}`).join("\n") });
  request.mockClear();
  const over = await callTool(ctx, "scan", { terms: ["盘点"], context: 9, limit: 1000 });
  expect(over.isError).toBe(false);
  expect(over.text).toContain("1 个材料共 450 行命中，显示前 400 行");
  expect(over.text).toContain("L400: 盘点 396 ⏎ 盘点 397 ⏎ 盘点 398 ⏎ 盘点 399 ⏎ 盘点 400 ⏎ 盘点 401 ⏎ 盘点 402");
  expect(over.text).not.toContain("L401:");
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ limit: 400, context: 3 }), 60_000);
  expect(reader.pids).toHaveLength(1);
});

it("counts only sources and lines with visible matches when replaying chats and conversations", async () => {
  const { app, ctx } = await setup();
  const replay = { ...ctx, view: { asOf: "2026-06-01T00:00:00.000Z", cache: new Map() } };
  const text = "[2026-06-01 00:00] 退款不可见\n续行不可见\n[2026-05-01 09:00] REFUND\n补充\n退款第二条";
  const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_replay", title: "回放群", text });
  await run(app.db, "update sources set captured_at = ? where id = ?", "2026-01-01T00:00:00.000Z", chat.id);
  const reader = readProcess(app), request = vi.spyOn(reader, "request");
  const result = await callTool(replay, "scan", { terms: ["退款", "refund"], context: 1, limit: 1 });
  expect(result.text).toContain("1 个材料共 2 行命中，显示前 1 行");
  expect(result.text).toContain("L3: [2026-05-01 09:00] REFUND ⏎ 补充");
  expect(result.text).not.toContain("不可见");
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "scan-lines", textKinds: ["chat", "conversation"] }), 60_000);
  const { rows } = await request.mock.results[0].value as ScanLinesResult;
  expect(rows[0].text).toBe(text);
  const later = await upsertSource(app, { spaceId: "personal", kind: "conversation", uri: "conversation:demo", title: "对话", text: "[2026-06-02 09:00] 退款不可见" });
  await run(app.db, "update sources set captured_at = ? where id = ?", "2026-02-01T00:00:00.000Z", later.id);
  expect((await callTool(replay, "scan", { terms: ["不可见"] })).text).toBe("0 个材料共 0 行命中；有效记忆 0 条。");
  expect((await callTool(replay, "scan", { terms: ["退款", "refund"], context: 1, limit: 1 })).text).toBe(result.text);
  expect((await callTool(ctx, "scan", { terms: ["退款", "refund"] })).text).toContain("2 个材料共 4 行命中");
});

it("reports scan timeouts as an incomplete scan with advice instead of empty results", async () => {
  const { app, ctx } = await setup();
  vi.spyOn(readProcess(app), "request").mockRejectedValueOnce(new SearchTimeout());
  const result = await callTool(ctx, "scan", { terms: ["退款"] });
  expect(result.text).toContain("超时");
  expect(result.text).toContain("空间或时间范围");
  expect(result.text).toContain("更具体的关键词");
  expect(result.text).not.toContain("0 个材料");
});

it("scans a replay's sources and memories at the question time and allowed levels", async () => {
  const { app, ctx } = await setup();
  const old = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "old.md", title: "旧材料", text: "退款旧规则" });
  await upsertSource(app, { spaceId: "personal", kind: "note", uri: "late.md", title: "后来材料", text: "退款新规则" });
  const asOf = "2026-06-01T00:00:00.000Z";
  await run(app.db, "update sources set captured_at = ?, attention = 'focus' where id = ?", asOf, old.id);
  for (const level of ["normal", "reference", "ignore"]) {
    const src = await upsertSource(app, { spaceId: "personal", kind: "note", uri: level, title: level, text: "退款 " + level });
    await run(app.db, "update sources set captured_at = ?, attention = ? where id = ?", asOf, level, src.id);
  }
  const scan = async (view?: ToolContext["view"]) => (await callTool({ ...ctx, view }, "scan", { terms: ["退款"] })).text;
  const baseline = await scan({ asOf });
  expect(baseline).toContain("3 个材料共 3 行命中");
  expect(baseline).toContain("退款旧规则");
  expect(baseline).not.toContain("退款新规则");
  expect(baseline).not.toContain("退款 ignore");
  const focused = await scan({ asOf, sourceLevels: ["focus", "reference"] });
  expect(focused).toContain("2 个材料共 2 行命中");
  expect(focused).toContain("退款 reference");
  expect(focused).not.toContain("退款 normal");
  expect(await scan({ asOf, sourceLevels: ["focus", "normal", "reference", "ignore"] })).toContain("4 个材料共 4 行命中");
  expect(await scan()).toContain("5 个材料共 5 行命中");
  await checkReplayMemories(ctx, asOf);
});

async function checkReplayMemories(ctx: ToolContext, asOf: string) {
  const { app } = ctx;
  const past = await remember(app, { spaceId: "personal", kind: "fact", subject: "财务手续", content: "报销单每月二十五日截止。" });
  const literal = await remember(app, { spaceId: "personal", kind: "fact", content: "表格示例\n（撤回原因：资料不全）" });
  await run(app.db, "update memories set created_at=? where id in (?,?)", asOf, past.id, literal.id);
  await retract(app, past.id, "本月改用电子单，报销单停用");
  const scan = async (term: string) => (await callTool({ ...ctx, view: { asOf } }, "scan", { terms: [term] })).text;
  expect(await scan("电子单")).not.toContain(past.id);
  expect(await scan("财务手续")).toContain(past.id);
  const original = await scan("报销单");
  expect(original).toContain(past.id);
  expect(original).not.toContain("电子单");
  expect(await scan("资料不全")).toContain("（撤回原因：资料不全）");
  await tx(app.db, async () => {
    for (let i = 0; i < 60; i++) await run(app.db,
      "insert into memories(id,space_id,kind,content,created_at,updated_at) values(?,'personal','fact',?,?,?)",
      `bill-${i}`, `第 ${i} 份电子单`, asOf, asOf);
  });
  const full = await scan("电子单");
  expect(full).toContain("有效记忆 60 条");
  expect(full).not.toContain(past.id);
  expect((await callTool(ctx, "scan", { terms: ["报销单"] })).text).not.toContain(past.id);
  await run(app.db, "update memories set valid_to=? where id=?", asOf, past.id);
  expect(await scan("报销单")).not.toContain(past.id);
}

it("keeps member readable-source filtering after scan results return from the child", async () => {
  const { app, ctx } = await setup();
  await createUser(app, { id: "member", name: "小林" });
  const sid = (await createSpace(app, { id: "shared", name: "共享空间" })).id;
  await addMember(app, sid, "member", "reader");
  const visible = await upsertSource(app, { spaceId: sid, kind: "note", uri: "visible.md", title: "可读", text: "退款公开规则" });
  const hidden = await upsertSource(app, { spaceId: sid, kind: "note", uri: "hidden.md", title: "受限", text: "退款受限规则", meta: { date: "2020-01-01" } });
  await run(app.db, "update sources set visibility = 'restricted' where id = ?", hidden.id);
  const result = await callTool({ ...ctx, userId: "member", spaceId: sid, spaces: [sid] }, "scan", { terms: ["退款"], limit: 1 });
  expect(result.text).toContain("1 个材料共 1 行命中");
  expect(result.text).toContain("L1: 退款公开规则");
  expect(result.text).toContain(visible.id);
  expect(result.text).not.toContain(hidden.id);
  expect(result.text).not.toContain("退款受限规则");
});

it("resolves exact URIs through the index without a suffix request, including competing suffixes", async () => {
  const { app, ctx } = await setup();
  const exact = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "plan.md", title: "计划", text: "精确材料" });
  await upsertSource(app, { spaceId: "personal", kind: "note", uri: "other/plan.md", title: "另一份", text: "后缀材料" });
  const request = vi.spyOn(readProcess(app), "request");
  expect((await callTool(ctx, "read_source", { source: "plan.md" })).text).toContain(exact.id);
  expect(request).not.toHaveBeenCalled();
  const sql = "select id, space_id, uri from sources where uri = ? and deleted_at is null order by length(uri) limit 5";
  const plan = await queryPlan(app.db, sql, ["plan.md"], ["sources_uri"]);
  if (plan.sqlite !== null) expect(plan.sqlite).toMatch(/USING INDEX sources_uri/);
});

it("限域外和不存在的材料编号都不走路径后缀查询，也不会读到另一份同名文件", async () => {
  const { app, ctx } = await setup();
  await createSpace(app, { id: "other", name: "项目 A" });
  const outside = await upsertSource(app, { spaceId: "other", kind: "note", uri: "notes/one", title: "内部说明", text: "原始规则" });
  const path = "docs/" + outside.id;
  const local = await upsertSource(app, { spaceId: "personal", kind: "note", uri: path, title: "本地记录", text: "另一份材料" });
  const request = vi.spyOn(readProcess(app), "request");
  const scoped = { ...ctx, spaces: ["personal"] };
  for (const source of [outside.id, "src:" + outside.id + "#L1", "s0123456780123456789", "se0123456780123456789"]) {
    const res = await callTool(scoped, "read_source", { source });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("本次可读空间");
    expect(res.text).not.toMatch(/内部说明|原始规则|另一份材料|项目 A/);
  }
  expect((await callTool(scoped, "read_source", { source: path })).text).toContain(local.id);
  expect((await callTool(ctx, "read_source", { source: outside.id })).text).toContain("原始规则");
  expect(request.mock.calls.filter(([job]) => job.op === "sql" && job.stage === "resolve-source")).toHaveLength(0);
});

it("resolves suffixes in the child and keeps multiple-candidate, missing and scope behavior", async () => {
  const { app, ctx } = await setup();
  const source = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "docs/plan.md", title: "计划", text: "后缀正文" });
  const request = vi.spyOn(readProcess(app), "request");
  expect((await callTool(ctx, "read_source", { source: "plan.md" })).text).toContain(source.id);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "sql", stage: "resolve-source", params: ["%plan.md"] }), 60_000);
  const second = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "other/plan.md", title: "另一份", text: "另一份正文" });
  const ambiguous = await callTool(ctx, "read_source", { source: "plan.md" });
  expect(ambiguous.isError).toBe(true);
  expect(ambiguous.text).toContain("对应多个材料");
  expect(ambiguous.text).toContain(second.id);
  expect((await callTool(ctx, "read_source", { source: "missing.md" })).text).toContain("找不到材料 missing.md");
  await createSpace(app, { id: "other", name: "别的空间" });
  const outside = await upsertSource(app, { spaceId: "other", kind: "note", uri: "outside/scope.md", title: "范围", text: "不可读正文" });
  const scoped = await callTool({ ...ctx, spaces: ["personal"] }, "read_source", { source: "scope.md" });
  expect(scoped.isError).toBe(true);
  expect(scoped.text).not.toContain(outside.id);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ stage: "resolve-source", params: ["%scope.md", "personal"] }), 60_000);
});

it("resolves design URL aliases in the child and preserves ambiguity with exact URIs", async () => {
  const { app } = await setup();
  const url = "https://example.com/design";
  const alias = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "design.md", title: "方案", text: "方案正文", meta: { url } });
  const who = { userId: "owner", spaces: ["personal"] };
  const request = vi.spyOn(readProcess(app), "request");
  expect(await resolveDesignSources(app, [url], who)).toEqual([`src:${alias.id}`]);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "sql", stage: "resolve-design-source", params: [url, url] }), 60_000);
  await upsertSource(app, { spaceId: "personal", kind: "doc", uri: url, title: "同名方案", text: "另一份方案" });
  await expect(resolveDesignSources(app, [url], who)).rejects.toThrow(/对应多个材料/);
  request.mockClear();
  expect(await resolveDesignSources(app, [`src:${alias.id}`], who)).toEqual([`src:${alias.id}`]);
  expect(request).not.toHaveBeenCalled();
  const unicodeUrl = "https://example.com/unicode-design";
  const candidates = await seqMap(["a", "bb", "ccc", "dddd", "eeeee", "😀😀😀"], uri => upsertSource(app, { spaceId: "personal", kind: "doc", uri, title: "方案", text: "方案正文", meta: { url: unicodeUrl } }));
  try {
    await resolveDesignSources(app, [unicodeUrl], who);
    throw new Error("Expected ambiguous sources");
  } catch (e) {
    expect((e as Error).message).toContain(candidates[5].id);
    expect((e as Error).message).not.toContain(candidates[4].id);
  }
});

it("counts space content in the child exactly like plain counts, with both chunk populations indexed", async () => {
  const { app } = await setup();
  await createSpace(app, { id: "counts", name: "计数空间" });
  const first = await upsertSource(app, { spaceId: "counts", kind: "note", uri: "first.md", title: "第一份", text: "第一份材料" });
  await upsertSource(app, { spaceId: "counts", kind: "note", uri: "second.md", title: "第二份", text: "第二份材料" });
  await run(app.db, "update chunks set embedding = ? where source_id = ?", new Uint8Array(new Float32Array([1, 0]).buffer), first.id);
  const request = vi.spyOn(readProcess(app), "request");
  const content = await spaceContent(app, "counts");
  const bookkeeping = new Set(["space_members", "change_log", "metrics", "vector_log", "page_reads", "git_commit_cursors", "pulled_repositories"]);
  const expected = (await seqMap(await seqFilter((await all<{ name: string }>(app.db, "select name from sqlite_master where type = 'table'")).map(r => r.name), async t => !bookkeeping.has(t) && !/_(?:text|bm25|pg_textsearch)$/.test(t) && (await all<{ name: string }>(app.db, `pragma table_info("${t}")`)).some(c => c.name === "space_id")), async table => ({ table, count: Number((await one<{ n: number }>(app.db, `select count(*) n from "${table}" where space_id = ?`, "counts"))!.n) })))
    .filter(r => r.count > 0);
  expect(content.map(({ table, count }) => ({ table, count }))).toEqual(expected);
  expect(content.find(c => c.table === "sources")).toMatchObject({ label: "材料", count: 2 });
  expect(content.find(c => c.table === "chunks")?.count).toBe(Number((await one<{ n: number }>(app.db, "select count(*) n from chunks where space_id = ?", "counts"))!.n));
  for (const row of content) expect(row.count).toBe(Number((await one<{ n: number }>(app.db, `select count(*) n from "${row.table}" where space_id = ?`, "counts"))!.n));
  expect(content.some(c => c.table === "space_members" || c.table === "vector_log")).toBe(false);
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ stage: "space-content", sql: expect.stringContaining("embedding is not null") }), 60_000);
  for (const [condition, index] of [["is not null", "chunks_vector_space"], ["is null", "chunks_unembedded"]]) {
    const sql = `select count(*) from chunks where space_id = ? and embedding ${condition}`;
    const plan = await queryPlan(app.db, sql, ["counts"], [index]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain(index);
  }
  expect(await spaceContent(app, "absent")).toEqual([]);
});

it("deletes empty spaces without counting, and counts in the child only when refusing content", async () => {
  const { app } = await setup();
  await createSpace(app, { id: "empty", name: "空空间" });
  const request = vi.spyOn(readProcess(app), "request");
  expect(await deleteSpace(app, "empty")).toEqual({ deleted: "empty" });
  expect(request).not.toHaveBeenCalled();
  await createSpace(app, { id: "full", name: "有内容" });
  await upsertSource(app, { spaceId: "full", kind: "note", uri: "note.md", title: "笔记", text: "一份笔记" });
  await expect(deleteSpace(app, "full")).rejects.toThrow(/材料 1/);
  expect((await getSpace(app, "full")).id).toBe("full");
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ stage: "space-content" }), 60_000);
  await expect(deleteSpace(app, "personal")).rejects.toThrow(/个人空间不能删除/);
  await createSpace(app, { id: "chunks-only", name: "只有切块" });
  await run(app.db, "update chunks set space_id = ? where space_id = ?", "chunks-only", "full");
  await expect(deleteSpace(app, "chunks-only")).rejects.toThrow(/材料切块 1/);
});

it("syncs live document tokens through the read process and uses the document expression index", async () => {
  const { app } = await setup();
  for (const [uri, token] of [["first", "token-a"], ["copy", "token-a"], ["second", "token-b"]])
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `https://tenant.larkoffice.com/docx/${uri}`, title: uri, text: "文档内容", meta: { documentId: token } });
  const removed = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "removed", title: "删除的", text: "已删", meta: { documentId: "removed-token" } });
  await run(app.db, "update sources set deleted_at = ? where id = ?", "2026-12-01", removed.id);
  await upsertSource(app, { spaceId: "personal", kind: "note", uri: "not-doc", title: "笔记", text: "笔记", meta: { documentId: "note-token" } });
  const publicity = vi.fn(async () => "tenant_readable");
  setDocPublicityForTests(publicity);
  const request = vi.spyOn(readProcess(app), "request");
  expect(await syncDocPublic(app)).toBe(2);
  expect(publicity.mock.calls).toHaveLength(2);
  expect((await all<{ token: string }>(app.db, "select token from lark_doc_public order by token")).map(r => r.token)).toEqual(["token-a", "token-b"]);
  const job = request.mock.calls[0][0];
  expect(job).toMatchObject({ op: "sql", stage: "lark-doc-public" });
  if (job.op !== "sql") throw new Error("Expected a SQL read");
  const sqlite = await sqlitePlan(app.db, job.sql, ...job.params);
  if (sqlite) expect(sqlite.join("\n")).toContain("sources_doc_token");
  const lookup = "select id from sources where kind = 'doc' and deleted_at is null and json_extract(meta, '$.documentId') = ?";
  // MySQL 的 sources_doc_lookup 有相同的表达式，单独验证按令牌查找的索引。
  const lookupSql = mysqlMode ? lookup.replace("from sources", "from sources indexed by sources_doc_token") : lookup;
  const lookupPlan = await queryPlan(app.db, lookupSql, ["token-a"], ["sources_doc_token"]);
  if (lookupPlan.sqlite !== null) expect(lookupPlan.sqlite).toMatch(/SEARCH sources USING INDEX sources_doc_token/);
  expect(await syncDocPublic(app)).toBe(0);
});

it("selects member document checks in the child while keeping permissions and freshness filters", async () => {
  const { app } = await setup();
  await createUser(app, { id: "member", name: "小林" });
  await storeConnection(app, { userId: "member", provider: "lark", accountId: "account", accountName: "示例账号", scopes: [], accessToken: "test-token", expiresIn: 7200 });
  const doc = (token: string) => upsertSource(app, { spaceId: "personal", kind: "doc", uri: `https://tenant.larkoffice.com/docx/${token}`, title: token, text: "文档内容", meta: { documentId: token } });
  const due = await doc("due"), fresh = await doc("fresh"), open = await doc("open"), hidden = await doc("hidden");
  await run(app.db, "insert into source_access(source_id, user_id, allowed, checked_at) values(?, ?, 1, ?)", fresh.id, "member", new Date().toISOString());
  await run(app.db, "insert into lark_doc_public(token, obj_type, open, checked_at, ok) values(?, 'docx', 1, ?, 1)", "open", new Date().toISOString());
  await run(app.db, "update sources set visibility = 'restricted' where id = ?", hidden.id);
  const fetch = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: { auth_result: true } })));
  setAuthFetchForTests(fetch as typeof globalThis.fetch);
  const request = vi.spyOn(readProcess(app), "request");
  expect(await syncMemberDocAccess(app)).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await one(app.db, "select allowed from source_access where source_id = ? and user_id = ?", due.id, "member")).toEqual({ allowed: 1 });
  expect(await one(app.db, "select 1 from source_access where source_id = ?", open.id)).toBeUndefined();
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ op: "sql", stage: "lark-member-doc-access" }), 60_000);
});
