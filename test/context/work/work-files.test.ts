import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { describe, expect, it } from "vitest";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { one, run } from "../../../src/core/db.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { shortcomings, shortcomingsText } from "../../../src/context/memory/gaps.ts";
import { fireScheduledRule } from "../../../src/loops/rules/engine.ts";
import { listFirings, saveRule } from "../../../src/loops/rules/store.ts";
import { deleteSource, getSource, sourceText } from "../../../src/context/sources/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { writeWorkFile, fileWorkRecords, undoWorkRecords, processByDefault, expireWorkFiles, expiryFrom, listWorkFiles, moveWorkFile } from "../../../src/context/sources/work.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { enableDefinitions, testApp } from "../../helpers.ts";

const agentCtx = async (app: Awaited<ReturnType<typeof testApp>>, runId: string | null = null) =>
  (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
const idOf = (text: string) => /src:(\S+?)（/.exec(text)![1];

describe("working files", () => {
  it("keeps a long task's results on its item: create, append, read back from the item", async () => {
    const app = await testApp();
    const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "统计一年内的报警群", userId: "owner" });
    const ctx = await agentCtx(app);
    const first = await callTool(ctx, "write_file", { path: "alerts/一年内的群", title: "报警群清单", content: "## 已扫描\n- 群 A：12 条报警", item: item.id });
    expect(first.text).toMatch(/已新建工作文件 src:\S+（work\/alerts\/一年内的群，.*永久，挂在事项/);
    const id = idOf(first.text);
    const second = await callTool(ctx, "write_file", { path: "/alerts/一年内的群", content: "- 群 B：3 条报警", mode: "append" });
    expect(second.text).toContain("已追加到");
    expect(await sourceText(app, id)).toBe("## 已扫描\n- 群 A：12 条报警\n\n- 群 B：3 条报警");
    // The link survives a write that does not repeat it; the item shows the file and one timeline entry.
    const read = JSON.parse((await callTool(ctx, "read_item", { item_id: item.id })).text);
    expect(read.files).toEqual([expect.objectContaining({ id: `src:${id}`, path: "work/alerts/一年内的群", title: "报警群清单" })]);
    expect(read.events.filter((e: { text: string }) => e.text.includes("工作文件"))).toHaveLength(1);
    expect(await getSource(app, id)).toMatchObject({ kind: "work", meta: { writes: 2 } });
    // Searchable like any original.
    expect((await callTool(ctx, "search", { query: "报警群清单" })).text).toContain(id);
    const content = await sourceText(app, id);
    const opened = await callTool(ctx, "read_source", { source: id });
    const base = /工作文件修订 (w\w+)/.exec(opened.text)![1];
    const rename = await callTool(ctx, "write_file", { path: "alerts/一年内的群", base, title: "报警群记录", content });
    expect(rename.isError, rename.text).toBe(false);
    expect(await getSource(app, id)).toMatchObject({ title: "报警群记录", meta: { links: { item: item.id } } });
    expect(await sourceText(app, id)).toBe(content);
    expect((await callTool(ctx, "search", { query: "报警群记录" })).text).toContain(id);
    app.db.close();
  });

  it("expires temporary files into tombstones and leaves permanent ones", async () => {
    const app = await testApp();
    const ctx = await agentCtx(app);
    const draft = idOf((await callTool(ctx, "write_file", { path: "weekly/2026-W43", content: "周一：…", expires: "14d" })).text);
    const keep = idOf((await callTool(ctx, "write_file", { path: "reports/2026-Q4", content: "季度报告" })).text);
    expect((await listWorkFiles(app)).map((f) => f.id).sort()).toEqual([draft, keep].sort());
    expect(await expireWorkFiles(app, new Date(Date.now() + 15 * 86400_000).toISOString())).toBe(1);
    expect((await getSource(app, draft)).deletedAt).not.toBeNull();
    expect((await getSource(app, keep)).deletedAt).toBeNull();
    // Writing the same path again brings it back as a new file (fresh expiry, nothing appended to the old text).
    const again = await callTool(ctx, "write_file", { path: "weekly/2026-W43", content: "下一轮", mode: "append", expires: "never" });
    expect(again.text).toContain("已新建");
    expect(await sourceText(app, draft)).toBe("下一轮");
    expect(expiryFrom("2w", 0)).toBe(new Date(14 * 86400_000).toISOString());
    expect(() => expiryFrom("下周")).toThrow(/看不懂/);
    app.db.close();
  });

  it("a scheduled rule's agent files its report under the rule, and the next firing is shown it", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "reporter", description: "整理周报", prompt: "整理周报。" }, "user");
    const rule = await saveRule(app, { name: "周报素材", description: "每天把今天的进展追加到本周周报草稿", enabled: true, trigger: { event: "schedule", once: "event", cron: "0 18 * * 1-5" }, judge: "code", conditions: null, actions: [{ type: "agent", spec: "reporter", task: "追加今天的进展", ownTopic: false, reply: "none" }] });
    await fireScheduledRule(app, rule.id);
    const runId = (await listFirings(app, rule.id))[0].results[0].runId!;
    const firstTask = JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id = ?", runId))!.input).task as string;
    expect(firstTask).not.toContain("这条规则的工作文件");
    // The agent writes without naming the rule: the run it is in ties the file to it.
    const r = await callTool(await agentCtx(app, runId), "write_file", { path: "weekly/2026-W43", content: "周一：上线了 A", expires: "30d" });
    expect(r.text).toContain(`挂在规则 ${rule.id}`);
    // That firing's run is over by the next one (a firing while it waits would join it, rule-merge.test.ts).
    await run(app.db, "update runs set status = 'done' where id = ?", runId);
    await run(app.db, "delete from rule_handled");
    await new Promise((res) => setTimeout(res, 5));
    await fireScheduledRule(app, rule.id);
    const next = (await listFirings(app, rule.id))[0].results[0].runId!;
    const task = JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id = ?", next))!.input).task as string;
    expect(task).toContain("这条规则的工作文件");
    expect(task).toContain("work/weekly/2026-W43");
    app.db.close();
  });

  it("takes a rule's working files along when the rule moves to another space, and lets the owner move a shared one", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    saveAgentSpec(app, { name: "reporter", description: "整理周报", prompt: "整理周报。" }, "user");
    const input = { name: "周报素材", description: "每天把今天的进展追加到本周周报草稿", enabled: true, trigger: { event: "schedule" as const, once: "event" as const, cron: "0 18 * * 1-5" }, judge: "code" as const, conditions: null, actions: [{ type: "agent" as const, spec: "reporter", task: "追加今天的进展", ownTopic: false, reply: "none" as const }] };
    const rule = await saveRule(app, { ...input, spaceId: "personal" });
    await fireScheduledRule(app, rule.id);
    const runId = (await listFirings(app, rule.id))[0].results[0].runId!;
    const mine = idOf((await callTool(await agentCtx(app, runId), "write_file", { path: "weekly/2026-W43", content: "周一：上线了 A" })).text);
    // A list several rules read, tied to none of them.
    const shared = idOf((await callTool(await agentCtx(app), "write_file", { path: "duty/名单", content: "小王、小李" })).text);
    await saveRule(app, { ...input, id: rule.id, spaceId: "project-a" });
    expect((await getSource(app, mine)).spaceId).toBe("project-a");
    expect((await getSource(app, shared)).spaceId).toBe("personal");
    expect((await listWorkFiles(app, { rule: rule.id, spaces: ["project-a"] })).map((f) => f.id)).toEqual([mine]);
    // The owner files the shared list under the project: same id, so what cites it still resolves.
    expect((await moveWorkFile(app, shared, "project-a", "规则都在项目 A")).spaceId).toBe("project-a");
    expect(await sourceText(app, shared)).toContain("小王");
    // A file already at that path in the target is not overwritten.
    const other = idOf((await callTool(await agentCtx(app), "write_file", { path: "duty/名单", content: "另一份" })).text);
    await expect(() => moveWorkFile(app, other, "project-a", "合并")).rejects.toThrow(/同路径/);
    // Once the one in the target is deleted, its tombstone makes way: the other moves in under its own id.
    await deleteSource(app, shared);
    expect((await moveWorkFile(app, other, "project-a", "合并")).spaceId).toBe("project-a");
    expect(await sourceText(app, other)).toContain("另一份");
    expect(await one(app.db, "select 1 from sources where id = ?", shared)).toBeUndefined();
    app.db.close();
  });

  it("moves a working file to the path the data files are kept under: same id, the title follows the path", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A" });
    const ctx = await agentCtx(app);
    const id = idOf((await callTool(ctx, "write_file", { path: "investigations/退款/2026-11-26-uid-明细", content: "UID 清单" })).text);
    const moved = await callTool(ctx, "move_file", { source: `src:${id}`, path: "数据/查数/2026-11-26 退款 UID 明细", space: "project-a", why: "查数的结果统一放在 数据/查数/" });
    expect(moved.text).toContain(`已挪到空间 project-a 的 数据/查数/2026-11-26 退款 UID 明细（src:${id}）`);
    expect(await getSource(app, id)).toMatchObject({ spaceId: "project-a", uri: "work/数据/查数/2026-11-26 退款 UID 明细", title: "2026-11-26 退款 UID 明细" });
    expect(await sourceText(app, id)).toBe("UID 清单");
    expect(await one(app.db, "select reason from source_moves where source_id = ?", id)).toMatchObject({ reason: expect.stringContaining("investigations/退款/2026-11-26-uid-明细 → 数据/查数/2026-11-26 退款 UID 明细") });
    expect((await callTool(ctx, "move_file", { source: id, why: "什么都不改" })).isError).toBe(true);
    const note = idOf((await callTool(ctx, "write_file", { path: "数据/查数/2026-11-26 退款 UID 明细", content: "个人空间里的同名" })).text);
    expect((await callTool(ctx, "move_file", { source: note, space: "project-a", why: "撞名" })).text).toContain("同路径");
    app.db.close();
  });

  it("suggests a case page when an item with a history of progress is closed", async () => {
    const app = await testApp();
    const ctx = await agentCtx(app);
    const item = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "排查登录超时", userId: "owner" });
    for (const note of ["复现：只在内网", "怀疑 DNS", "确认是代理超时"]) await callTool(ctx, "upsert_item", { id: item.id, note });
    const done = await callTool(ctx, "upsert_item", { id: item.id, status: "done", note: "调大代理超时后恢复" });
    expect(done.text).toContain("kind=case");
    const small = await upsertItem(app, undefined, { spaceId: "personal", kind: "todo", title: "交报销单", userId: "owner" });
    expect((await callTool(ctx, "upsert_item", { id: small.id, status: "done" })).text).not.toContain("kind=case");
    app.db.close();
  });
});

describe("工作文件：成果和过程记录", () => {
  it("过程记录不进普通检索，能按 id 打开、能被引用；没被引用的过期，被引用的不过期", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城" });
    expect(processByDefault("数据/查数/2026-11-20 退款.md", 100)).toBe(true);
    expect(processByDefault("weekly/2026-11-20.md", 60_000)).toBe(true);
    expect(processByDefault("weekly/2026-11-20.md", 2_000)).toBe(false);
    expect(processByDefault("报告/退款改造复盘.md", 80_000)).toBe(false);
    const log = await writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-20 退款明细.md", text: "退款明细 共 1284 个 UID 浮光掠影" });
    const report = await writeWorkFile(app, { spaceId: "shop", path: "报告/退款改造.md", text: "退款改造的结论 浮光掠影" });
    expect(log.process).toBe(true);
    expect(report.process).toBe(false);
    expect(log.expiresAt).not.toBeNull();
    expect(report.expiresAt).toBeNull();
    const hits = await search(app, "浮光掠影", { userId: "owner", spaces: ["shop"] });
    expect(hits.map((h) => h.sourceId ?? h.id)).not.toContain(log.id);
    expect(hits.length).toBeGreaterThan(0);
    expect((await search(app, "浮光掠影", { userId: "owner", spaces: ["shop"], includeIgnored: true })).some((h) => (h.sourceId ?? h.id) === log.id)).toBe(true);
    // Said otherwise by its writer: a result after all, searched, no expiry of its own.
    const kept = await writeWorkFile(app, { spaceId: "shop", path: "数据/查数/2026-11-21 汇总.md", text: "汇总", process: false });
    expect(kept.process).toBe(false);
    expect(await one(app.db, "select attention from sources where id = ?", kept.id)).toEqual({ attention: null });
    // The owner's own level is never overwritten.
    await run(app.db, "update sources set attention = 'focus', attention_by = 'owner' where id = ?", log.id);
    await writeWorkFile(app, { base: log.revision, spaceId: "shop", path: "数据/查数/2026-11-20 退款明细.md", text: "退款明细 第二版" });
    expect(await one(app.db, "select attention, attention_by from sources where id = ?", log.id)).toEqual({ attention: "focus", attention_by: "owner" });
    // Expiry: a cited one is kept.
    const other = await writeWorkFile(app, { spaceId: "shop", path: "数据/采集/2026-11-01.md", text: "采集" });
    await run(app.db, "insert into source_cites(source_id, ref, kind, at) values(?, 'page:shop/x', 'page', ?)", log.id, new Date(Date.now() - 3600_000).toISOString());
    const later = new Date(Date.now() + 40 * 86400_000).toISOString();
    expect(await expireWorkFiles(app, later)).toBe(1);
    expect(await one(app.db, "select deleted_at is not null gone from sources where id = ?", other.id)).toEqual({ gone: 1 });
    expect(await one(app.db, "select deleted_at is null alive, json_extract(meta, '$.expiresAt') exp from sources where id = ?", log.id)).toEqual({ alive: 1, exp: null });
    app.db.close();
  });

  it("已有的工作文件归一次类：先看、再改、能整个退回；本人定过级别的不动，跑两次不重复", async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城" });
    await enableDefinitions(app, "shop");
    const ids = [
      (await writeWorkFile(app, { spaceId: "shop", path: "报告/a.md", text: "成果" })).id,
      (await writeWorkFile(app, { spaceId: "shop", path: "数据/口径/数仓/t.md", text: "# t\n" })).id,
      (await writeWorkFile(app, { spaceId: "shop", path: "logs/2026-11-20.md", text: "x".repeat(60_000) })).id,
      (await writeWorkFile(app, { spaceId: "shop", path: "logs/2026-11-21.md", text: "y".repeat(60_000) })).id,
    ];
    // As files written before process records existed: no level, no flag.
    await run(app.db, "update sources set attention = null, attention_by = null, meta = json_remove(meta, '$.process', '$.keep', '$.expiresAt') where kind = 'work'");
    await run(app.db, "update sources set attention = 'normal', attention_by = 'owner' where id = ?", ids[3]);
    const preview = await fileWorkRecords(app);
    expect(preview).toMatchObject({ files: 4, process: 2, ownLevel: 1, changed: 1 });
    expect(await one(app.db, "select attention from sources where id = ?", ids[2])).toEqual({ attention: null });
    expect(await fileWorkRecords(app, { apply: true })).toMatchObject({ changed: 1 });
    expect(await one(app.db, "select attention, attention_by, json_extract(meta, '$.process') p from sources where id = ?", ids[2])).toEqual({ attention: "ignore", attention_by: "rule", p: 1 });
    expect(await fileWorkRecords(app, { apply: true })).toMatchObject({ changed: 0, already: 1 });
    expect(await one(app.db, "select attention from sources where id = ?", ids[3])).toEqual({ attention: "normal" });
    expect(await undoWorkRecords(app)).toMatchObject({ undone: 1 });
    expect(await one(app.db, "select attention, json_extract(meta, '$.process') p, json_extract(meta, '$.expiresAt') e from sources where id = ?", ids[2])).toEqual({ attention: null, p: null, e: null });
    expect(await undoWorkRecords(app)).toMatchObject({ undone: 0, rows: 0 });
    // On the patrol: once per data directory.
    const { fileWorkRecordsOnce } = await import("../../../src/context/sources/work.ts");
    expect(await fileWorkRecordsOnce(app, false)).toBeNull();
    expect(await one(app.db, "select attention from sources where id = ?", ids[2])).toEqual({ attention: null });
    expect(await fileWorkRecordsOnce(app, true)).toMatchObject({ changed: 1 });
    expect(await fileWorkRecordsOnce(app, true)).toBeNull();
    app.db.close();
  });
});

describe("shortcomings", () => {
  it("collects answers that found nothing, corrections, failures and rejected writes", async () => {
    const app = await testApp();
    const t = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const at = (m: number) => new Date(Date.now() - 3600_000 + m * 1000).toISOString();
    const msg = (id: string, role: string, text: string, m: number) => run(app.db, "insert into messages(id,conversation_id,role,text,created_at) values(?,?,?,?,?)", id, t.id, role, text, at(m));
    await msg("m1", "user", "项目 A 的发布窗口是什么时候？", 1);
    await msg("m2", "assistant", "知识库里没有找到项目 A 发布窗口的记录。", 2);
    await msg("m3", "user", "报销上限是多少", 3);
    await msg("m4", "assistant", "报销上限是 500 元。", 4);
    await msg("m5", "user", "不对，去年就改成 800 了", 5);
    await msg("m6", "user", "好的谢谢", 6);
    await run(app.db, "insert into runs(id,kind,status,title,error,created_at) values('r1','ingest','failed','整理','ACP connection closed',?)", at(7));
    await run(app.db, "insert into memory_rejections(id,space_id,tool,kind,content,codes,at) values('x1','personal','remember','fact','今天看了文档','[\"diary\"]',?)", at(8));
    const s = await shortcomings(app);
    expect(s.notFound).toEqual([expect.objectContaining({ messageId: "m2", question: "项目 A 的发布窗口是什么时候？" })]);
    expect(s.corrections).toEqual([expect.objectContaining({ messageId: "m5", answer: "报销上限是 500 元。" })]);
    expect(s.failedRuns).toEqual([expect.objectContaining({ kind: "ingest", n: 1, lastRunId: "r1" })]);
    expect(s.rejectedWrites).toMatchObject({ n: 1, codes: { diary: 1 } });
    const text = shortcomingsText(s);
    expect(text).toContain("msg:m2");
    expect(text).toContain("msg:m5");
    app.db.close();
  });
});

it("按字段或用途找工作文件，包括过程记录，受空间限制，可从原文回到写入运行", async () => {
  const app = await testApp();
  await createSpace(app, { id: "proj", name: "项目 A" });
  await enableDefinitions(app, "proj");
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "查退款", input: {} });
  const ctx = await agentCtx(app, r.id);
  const note = idOf((await callTool(ctx, "write_file", { path: "数据/查数/分批结果", content: "refund_id 核对退款人数" })).text);
  const other = idOf((await callTool(ctx, "write_file", { space: "proj", path: "数据/口径/平台/订单", content: "refund_id 核对退款人数" })).text);
  const lookup = { kind: "work", query: "REFUND_ID", space: "*" };
  expect((await callTool(ctx, "list_sources", lookup)).text).toContain(other);
  const { addSourceNote } = await import("../../../src/context/sources/intake/attention.ts");
  await addSourceNote(app, { sourceId: note, kind: "outdated", by: "owner", note: "换了去重字段" });
  await addSourceNote(app, { sourceId: other, kind: "wrong", by: "owner", note: "别处口径" });
  const scoped = { ...ctx, spaces: ["personal"] };
  const found = await callTool(scoped, "list_sources", lookup);
  expect(found.text).toContain(note);
  expect(found.text).toContain("已过时");
  expect(found.text).not.toContain("换了去重字段");
  expect(found.text).not.toContain("有误");
  const old = await writeWorkFile(app, { spaceId: "personal", path: "报告/退款盘点", text: "旧版盘点", expires: "2020-01-01" });
  const stale = await callTool(scoped, "list_sources", { ...lookup, query: "旧版盘点" });
  expect(stale.text).toContain(old.id);
  expect(stale.text).toContain("已到清理时间");
  expect(found.text).not.toContain(other);
  expect((await callTool(ctx, "list_sources", { ...lookup, query: "核对退款" })).text).toContain(note);
  expect((await callTool(ctx, "list_sources", { ...lookup, query: "refund%id" })).text).not.toContain(note);
  expect((await callTool(ctx, "list_sources", { query: "REFUND_ID" })).text).not.toContain(note);
  expect((await callTool(ctx, "read_source", { source: note })).text).toContain("run:" + r.id);
  expect((await callTool({ ...ctx, commandHomeUser: null }, "read_source", { source: note })).text).not.toContain("run:" + r.id);
  app.db.close();
});

it("工作文件只接受读到的修订，并发新建、覆盖、改回原文和删后重建都不会误认", async () => {
  const app = await testApp();
  const ctx = await agentCtx(app);
  const file = { spaceId: "personal", path: "报告/交接", text: "第一版" };
  const attempts = await Promise.allSettled([writeWorkFile(app, file), writeWorkFile(app, file)]);
  expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(attempts.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  const first = attempts.find(r => r.status === "fulfilled")!.value;
  const opened = await callTool(ctx, "read_source", { source: first.id });
  expect(opened.text).toContain(`工作文件修订 ${first.revision}`);
  const missing = await callTool(ctx, "write_file", { path: file.path, content: "不能覆盖" });
  expect(missing.isError).toBe(true);
  expect(missing.text).toContain("read_source");
  const update = (text: string) => writeWorkFile(app, { ...file, text, base: first.revision });
  const results = await Promise.allSettled([update("第二版"), update("并发修改")]);
  expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  const current = results.find(r => r.status === "fulfilled")!.value;
  const reset = await writeWorkFile(app, { ...file, base: current.revision });
  expect(reset.revision).not.toBe(first.revision);
  await expect(update("再次覆盖")).rejects.toMatchObject({ status: 409 });
  await deleteSource(app, first.id);
  const recreated = await writeWorkFile(app, file);
  expect(recreated.id).toBe(first.id);
  expect(recreated.revision).not.toBe(first.revision);
  await expect(update("旧稿")).rejects.toMatchObject({ status: 409 });
  expect(await sourceText(app, first.id)).toBe(file.text);
  app.db.close();
});

it("相同正文只调整留存也更换修订，整份替换保留留存、挂靠和过程标记，追加不会互相覆盖", async () => {
  const app = await testApp();
  const file = { spaceId: "personal", path: "备查/汇总", text: "表头" };
  const initial = await writeWorkFile(app, { ...file, process: true, links: { rule: "weekly" } });
  const kept = await writeWorkFile(app, { ...file, base: initial.revision, expires: "never" });
  expect(kept.revision).not.toBe(initial.revision);
  const reset = await writeWorkFile(app, { ...file, text: "新表头", base: kept.revision });
  expect(reset).toMatchObject({ expiresAt: null, process: true });
  await Promise.all(["甲", "乙"].map(text => writeWorkFile(app, { ...file, text, mode: "append" })));
  expect((await sourceText(app, initial.id)).split("\n\n").sort()).toEqual(["新表头", "甲", "乙"].sort());
  expect(await getSource(app, initial.id)).toMatchObject({ meta: { writes: 5, keep: true, process: true, links: { rule: "weekly" } } });
  await expect(writeWorkFile(app, { ...file, path: "别处", base: reset.revision })).rejects.toMatchObject({ status: 409 });
  const fixed = await writeWorkFile(app, { ...file, path: "临时记录", process: true, expires: "5d" });
  expect((await writeWorkFile(app, { ...file, path: "临时记录", mode: "append" })).expiresAt).toBe(fixed.expiresAt);
  app.db.close();
});
