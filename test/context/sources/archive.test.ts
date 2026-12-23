import { afterEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { importFile } from "../../../src/context/sources/import.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { adoptPending, compactArchiveQueue, queueArchive, listArchiveRules, orderArchiveRules, matchesArchive, applyArchivePreview, archiveHistory, moveSource, previewArchive, saveArchiveRule, sourceRoute } from "../../../src/context/sources/intake/archive.ts";
import { getSource, sourceText, upsertSource } from "../../../src/context/sources/store.ts";
import { vectorIndex } from "../../../src/context/search/vectors/vectors.ts";
import { createRun, getRun, listRuns, __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { scheduleIngest } from "../../../src/kernel/agent/jobs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { createThread, resolveThread, setChatSettings } from "../../../src/kernel/agent/session/threads.ts";
import { captureSpace } from "../../../src/kernel/identity/capture-space.ts";
import { runActions } from "../../../src/loops/rules/actions.ts";
import { getRule, saveRule } from "../../../src/loops/rules/store.ts";
import { persistChatMessages } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { importLarkDocument } from "../../../src/adapters/channels/lark/docs/lark-docs.ts";

const apps: ReturnType<typeof testApp>[] = [];
function setup() {
  const app = testApp(); apps.push(app);
  createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
  return app;
}
afterEach(async () => {
  setLarkCliForTests(null);
  apps.splice(0).forEach(a => a.db.close());
  vectorIndex().clear();
  // Each fixture performs synchronous Git/SQLite work; let the worker report between fixtures.
  await setImmediate();
});
const material = { spaceId: "personal", kind: "doc" as const, uri: "https://example.com/a", title: "项目 A 设计", text: "接口设计与发布计划", archive: true };
const rule = { name: "项目文档", description: "项目 A 标题的材料归到项目 A", target: "project-a", enabled: true, conditions: { field: "title" as const, op: "contains" as const, value: "项目 A" } };

describe("source archiving", () => {
  it("rejects unknown source kinds in saved rules and AI drafts", async () => {
    const app = setup();
    const invalid = { ...rule, conditions: { field: "kind", op: "equals", value: "document" } };
    expect(() => saveArchiveRule(app, invalid)).toThrow("doc");
    const r = createRun(app, { userId: "owner", kind: "archive-rule-draft", spaceId: "personal", title: "归档草稿" });
    const ctx: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "archive-rule-writer" };
    expect((await callTool(ctx, "propose_archive_rule", invalid)).isError).toBe(true);
    expect(getRun(app, r.id).output.rule).toBeUndefined();
    expect((await callTool(ctx, "propose_archive_rule", { ...invalid, conditions: { field: "kind", op: "in", value: ["doc", "note"] } })).isError).toBe(false);
    expect(getRun(app, r.id).output.rule).toMatchObject({ enabled: false, conditions: { value: ["doc", "note"] } });
  });
  it("groups waiting material by final space when rules resolve it as its 整理 starts", async () => {
    const app = setup();
    const a = upsertSource(app, material);
    const b = upsertSource(app, { ...material, uri: "second" });
    const c = upsertSource(app, { ...material, uri: "third", title: "项目 B 设计" });
    // Waiting to be judged, they go into the space's 整理 like any other material: no 归属判断 run.
    scheduleIngest(app, "personal", [a.id, b.id, c.id]);
    expect(listRuns(app, { kind: "archive" })).toHaveLength(0);
    saveArchiveRule(app, rule);
    saveArchiveRule(app, { ...rule, target: "project-b", conditions: { field: "title", op: "contains", value: "项目 B" } });
    const ingest = listRuns(app, { kind: "ingest" })[0];
    run(app.db, "update runs set status='running' where id=?", ingest.id);
    // Rules win when it starts: everything is filed, nothing is left to read here (no AI needed).
    const out = await __testHandlers.get("ingest")!({ app, run: ingest, signal: new AbortController().signal, event() {}, output() {} });
    expect(out).toMatchObject({ quiet: true });
    const ingests = listRuns(app, { kind: "ingest", status: "queued" });
    expect(ingests).toHaveLength(2);
    expect(ingests.find(r => r.spaceId === "project-a")?.input.sourceIds).toEqual([a.id, b.id]);
    expect(ingests.find(r => r.spaceId === "project-b")?.input.sourceIds).toEqual([c.id]);
    expect([a, b, c].map(s => sourceRoute(app, s.id)?.pending)).toEqual([0, 0, 0]);
    expect(listRuns(app, { kind: "archive" })).toHaveLength(0);
  });
  it("routes automatically captured text attachments while preserving explicit imports", async () => {
    const app = setup();
    saveArchiveRule(app, rule);
    const file = join(app.home, "项目 A 说明.md");
    writeFileSync(file, "# 项目 A\n离线编辑功能的说明。");
    const captured = await importFile(app, "personal", file, { user: "owner", uri: "attachment:auto", archive: true });
    const manual = await importFile(app, "personal", file, { user: "owner", uri: "attachment:manual" });
    expect(getSource(app, captured!.id).spaceId).toBe("project-a");
    expect(sourceRoute(app, captured!.id)?.mode).toBe("rule");
    expect(getSource(app, manual!.id).spaceId).toBe("personal");
    expect(sourceRoute(app, manual!.id)?.mode).toBe("manual");
  });
  it("rejects removed opaque fields, disables legacy rules as a whole, and matches readable channel choices", () => {
    const app = setup();
    for (const field of ["meta.chatId", "meta.wikiSpaceId", "meta.wikiNodeToken", "meta.wikiParentNodeToken", "meta.parentUrl", "meta.via", "meta.author"]) {
      expect(() => saveArchiveRule(app, { ...rule, conditions: { field, op: "equals", value: "opaque" } })).toThrow();
    }
    run(app.db, "insert into archive_rules(id,body) values(?,?)", "legacy", JSON.stringify({ ...rule, conditions: { any: [{ field: "title", op: "contains", value: "项目 A" }, { field: "meta.chatId", op: "equals", value: "opaque" }] } }));
    expect(listArchiveRules(app)[0]).toMatchObject({ enabled: false, conditions: null, migrationNote: expect.any(String) });
    expect(getSource(app, upsertSource(app, material).id).spaceId).toBe("personal");
    const condition = { field: "channel", op: "equals", value: "lark" } as const;
    expect(matchesArchive(condition, { ...material, uri: "lark:chat" })).toBe(true);
    expect(matchesArchive(condition, { ...material, uri: "https://tenant.larkoffice.com/wiki/Example" })).toBe(true);
    expect(matchesArchive(condition, { ...material, uri: "https://larkoffice.com.example.com/doc" })).toBe(false);
    expect(() => saveArchiveRule(app, { ...rule, conditions: { field: "channel", op: "equals", value: "lark-cli" } })).toThrow();
  });

  it("routes by first enabled rule without an AI run and respects explicit imports and bindings", () => {
    const app = setup();
    const first = saveArchiveRule(app, rule);
    const second = saveArchiveRule(app, { ...rule, target: "project-b", enabled: false });
    saveArchiveRule(app, { ...second, enabled: true }, second.id);
    saveArchiveRule(app, { ...first, description: "修改不改变创建顺序" }, first.id);
    const s = upsertSource(app, material);
    expect(getSource(app, s.id).spaceId).toBe("project-a");
    expect(sourceRoute(app, s.id)?.mode).toBe("rule");
    expect(listRuns(app, { kind: "archive" })).toHaveLength(0);
    expect(getSource(app, upsertSource(app, { ...material, uri: "manual", archive: false }).id).spaceId).toBe("personal");
    expect(getSource(app, upsertSource(app, { ...material, uri: "bound", spaceId: "project-b" }).id).spaceId).toBe("project-b");
    setChatSettings(app, "lark-watch", "oc_example", { spaceId: "project-b" });
    expect(captureSpace(app, "lark", "oc_example", "owner")).toBe("project-b");
    setChatSettings(app, "lark", "oc_example", { spaceId: "personal" });
    expect(getSource(app, upsertSource(app, { ...material, uri: "lark:oc_example", kind: "chat", meta: { chatId: "oc_example" } }).id).spaceId).toBe("personal");
  });
  it("matches rules in the order the owner sets and refuses a stale order", () => {
    const app = setup();
    const first = saveArchiveRule(app, rule);
    const second = saveArchiveRule(app, { ...rule, target: "project-b" });
    expect(() => orderArchiveRules(app, [second.id])).toThrow("刷新");
    expect(orderArchiveRules(app, [second.id, first.id]).map((r) => r.id)).toEqual([second.id, first.id]);
    expect(getSource(app, upsertSource(app, material).id).spaceId).toBe("project-b");
  });

  it("keeps IDs, citation rows, chunk positions and vectors when moving; reimports update the same original", async () => {
    const app = setup();
    const s = upsertSource(app, material);
    const before = all<{ id: number; line_start: number; line_end: number }>(app.db, "select id,line_start,line_end from chunks where source_id=?", s.id);
    const vec = new Float32Array([1, 0]);
    run(app.db, "update chunks set embedding=? where source_id=?", Buffer.from(vec.buffer), s.id);
    run(app.db, "insert into page_cites(page_id,source_id,line_start,line_end,hash) values(?,?,?,?,?)", "personal/notes", s.id, 1, 1, getSource(app, s.id).hash);
    await vectorIndex().prepare(app, ["personal", "project-a"]);
    expect(vectorIndex().search(app, vec, ["personal"], 5)).toHaveLength(before.length);
    moveSource(app, s.id, "project-a", "本人确认归属");
    expect(sourceText(app, s.id)).toBe(material.text);
    expect(all(app.db, "select id,line_start,line_end from chunks where source_id=?", s.id)).toEqual(before);
    expect(one(app.db, "select source_id from page_cites where page_id='personal/notes'")).toMatchObject({ source_id: s.id });
    await vectorIndex().prepare(app, ["personal", "project-a"]);
    expect(vectorIndex().search(app, vec, ["personal"], 5)).toHaveLength(0);
    expect(vectorIndex().search(app, vec, ["project-a"], 5)).toHaveLength(before.length);
    const updated = upsertSource(app, { ...material, text: "接口设计已更新" });
    expect(updated.id).toBe(s.id);
    expect(getSource(app, s.id).spaceId).toBe("project-a");
    expect(all(app.db, "select id from sources where uri=?", material.uri)).toHaveLength(1);
    expect(archiveHistory(app, s.id)).toHaveLength(1);
  });

  it("retains personal until classification, batches candidates and delays ingest to their final spaces", async () => {
    const app = setup();
    const a = upsertSource(app, material);
    const b = upsertSource(app, { ...material, uri: "b" });
    // Nothing asked for 整理 (which judges what it reads): a while later the 归属判断 run takes them.
    expect(listRuns(app, { kind: "archive" })).toHaveLength(0);
    expect(adoptPending(app, 0)).toBe(2);
    const runs = listRuns(app, { kind: "archive" });
    expect(runs).toHaveLength(1);
    expect(runs[0].input.sourceIds).toEqual([a.id, b.id]);
    expect(getSource(app, a.id).spaceId).toBe("personal");
    expect(scheduleIngest(app, "personal", [a.id, b.id])).toBeNull();
    expect(sourceRoute(app, a.id)?.ingest).toBe(1);
    const ctx: ToolContext = { userId: "owner", app, runId: runs[0].id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "archivist" };
    expect((await callTool(ctx, "classify_source", { source_id: a.id, hash: getSource(app, a.id).hash, space: "project-a", reason: "项目目标一致" })).isError).toBe(false);
    const ingest = scheduleIngest(app, "personal", [a.id]);
    expect(ingest?.spaceId).toBe("project-a");
    expect((await callTool(ctx, "classify_source", { source_id: b.id, hash: getSource(app, b.id).hash, space: "personal", reason: "混合主题" })).isError).toBe(false);
    run(app.db, "update runs set status='done' where id=?", runs[0].id);
    upsertSource(app, { ...material, uri: "b" });
    expect(listRuns(app, { kind: "archive" })).toHaveLength(1);
  });

  it("previews historical rules and refuses stale, pinned or conflicting moves without losing data", async () => {
    const app = setup();
    const a = upsertSource(app, { ...material, archive: false });
    run(app.db, "delete from source_routes where source_id=?", a.id);
    const r = saveArchiveRule(app, rule);
    const rows = previewArchive(app, "personal");
    expect(rows[0]).toMatchObject({ id: a.id, target: "project-a", ruleId: r.id });
    upsertSource(app, { ...material, archive: false, text: "更新正文" });
    expect((await applyArchivePreview(app, "personal", [{ id: a.id, hash: rows[0].hash, ruleId: r.id, ruleVersion: rows[0].ruleVersion!, target: rows[0].target }]))[0].ok).toBe(false);
    const fresh = previewArchive(app, "personal")[0];
    saveArchiveRule(app, { ...rule, target: "project-b" }, r.id);
    expect((await applyArchivePreview(app, "personal", [{ id: a.id, hash: fresh.hash, ruleId: r.id, ruleVersion: fresh.ruleVersion!, target: fresh.target }]))[0].ok).toBe(false);
    saveArchiveRule(app, rule, r.id);
    upsertSource(app, { ...material, archive: false, spaceId: "project-a" });
    expect((await applyArchivePreview(app, "personal", [{ id: a.id, hash: fresh.hash, ruleId: r.id, ruleVersion: fresh.ruleVersion!, target: fresh.target }]))[0].ok).toBe(false);
    expect(getSource(app, a.id).spaceId).toBe("personal");
    expect(sourceText(app, a.id)).toBe("更新正文");
    moveSource(app, a.id, "project-b", "本人手动归属");
    expect(previewArchive(app, "project-b")[0].reason).toBe("已手动指定或绑定");
  });

  it("rechecks rules and permission scopes before the AI can move material", async () => {
    const app = setup();
    const a = upsertSource(app, material);
    adoptPending(app, 0);
    const runId = listRuns(app, { kind: "archive" })[0].id;
    const args = { source_id: a.id, hash: getSource(app, a.id).hash, space: "project-a", reason: "相关" };
    const ctx: ToolContext = { userId: "owner", app, runId, spaceId: "personal", spaces: ["personal"], tools: null, actor: "agent", role: "archivist" };
    expect((await callTool(ctx, "classify_source", args)).isError).toBe(true);
    expect((await callTool({ ...ctx, spaces: null, role: "assistant" }, "classify_source", args)).isError).toBe(true);
    const outside = upsertSource(app, { ...material, archive: false, uri: "outside" });
    expect((await callTool({ ...ctx, spaces: null }, "classify_source", { ...args, source_id: outside.id })).isError).toBe(true);
    saveArchiveRule(app, { ...rule, target: "project-b" });
    expect((await callTool({ ...ctx, spaces: null }, "classify_source", args)).isError).toBe(true);
    expect(getSource(app, a.id).spaceId).toBe("personal");
    upsertSource(app, material);
    expect(getSource(app, a.id).spaceId).toBe("project-b");
  });

  it("keeps chat message IDs and positions across a binding change and subsequent capture", () => {
    const app = setup();
    const message = { message_id: "om_example", create_time: "1000", msg_type: "text", content: JSON.stringify({ text: "项目 A 的进展" }), sender: { id: "ou_example", name: "小王" } };
    persistChatMessages(app, { chatId: "oc_example", spaceId: "personal", name: "讨论群", messages: [message] });
    const before = one<{ source_id: string; line: number }>(app.db, "select source_id,line from lark_messages where message_id=?", message.message_id)!;
    setChatSettings(app, "lark", "oc_example", { spaceId: "project-b" });
    persistChatMessages(app, { chatId: "oc_example", spaceId: "project-b", name: "讨论群", messages: [message, { ...message, message_id: "om_next", create_time: "2000" }] });
    expect(getSource(app, before.source_id).spaceId).toBe("project-b");
    expect(one(app.db, "select source_id,line from lark_messages where message_id=?", message.message_id)).toEqual(before);
    expect(all(app.db, "select id from sources where uri='lark:oc_example'")).toHaveLength(1);
    expect(captureSpace(app, "lark", "oc_example", "owner")).toBe("project-b");
    expect(resolveThread(app, { channel: "lark", chatId: "oc_example", userId: "owner" }).thread.spaceId).toBe("project-b");
  });

  it("reimports moved linked documents by alias without duplicating their identity", async () => {
    const app = setup();
    testLarkConfig(app).capture.docLinkDepth = 0;
    let rev = 1;
    setLarkCliForTests(async () => ({ data: { document: { content: `<title>项目 A 设计</title>\n第 ${rev} 版`, revision_id: String(rev) } } }));
    const url = "https://tenant.larkoffice.com/docx/Example";
    const a = await importLarkDocument(app, "personal", url, { archive: true });
    moveSource(app, a.id, "project-a", "属于项目 A", "ai");
    rev++;
    const b = await importLarkDocument(app, "personal", url, { archive: true });
    expect(b.id).toBe(a.id);
    expect(getSource(app, b.id).spaceId).toBe("project-a");
    expect(sourceText(app, b.id)).toContain("第 2 版");
    expect(all(app.db, "select id from sources where uri=?", url)).toHaveLength(1);
  });
});

describe("task rule context", () => {
  it("uses the main assistant and retains the schedule creation space and reply destination", async () => {
    const app = setup();
    const t = createThread(app, { channel: "lark", key: "oc_daily#omt_topic", spaceId: "project-a", userId: "owner" });
    const r = saveRule(app, { name: "每日摘要", description: "每天总结本项目", spaceId: "project-a", conversationId: t.id, trigger: { event: "schedule", cron: "0 18 * * *" }, actions: [{ type: "agent", reply: "auto" }] });
    expect(getRule(app, r.id).spaceId).toBe("project-a");
    const results = await runActions(app, r, { key: "tick", kind: "schedule", at: new Date().toISOString(), via: "schedule" }, "定时");
    const task = getRun(app, results[0].runId!);
    expect(task.spaceId).toBe("project-a");
    expect(task.input).toMatchObject({ spec: "assistant", threadId: t.id, assistantScope: { spaces: ["project-a"] }, lark: { chats: ["oc_daily"], draft: false } });
    expect(listRuns(app, { spaceId: "personal" })).toHaveLength(0);
    expect(listRuns(app, { spaceId: "project-a" })).toHaveLength(1);
  });
  it("sends a scheduled draft to the chosen Feishu topic and answers a web conversation directly", async () => {
    const app = setup();
    const lark = createThread(app, { channel: "lark", key: "oc_daily#omt_topic", spaceId: "project-a", userId: "owner" });
    const web = createThread(app, { channel: "web", spaceId: "project-a", userId: "owner" });
    const tick = { key: "tick", kind: "schedule" as const, at: new Date().toISOString(), via: "schedule" as const };
    const draft = (conversationId: string) => saveRule(app, { name: "每日摘要", description: "每天总结", spaceId: "project-a", conversationId, trigger: { event: "schedule", cron: "0 18 * * *" }, actions: [{ type: "agent", reply: "draft" }] });
    const toLark = getRun(app, (await runActions(app, draft(lark.id), tick, "定时"))[0].runId!).input;
    expect(toLark).toMatchObject({ conversationId: lark.id, lark: { chats: ["oc_daily"], draft: true } });
    expect(toLark).not.toHaveProperty("threadId");
    const toWeb = getRun(app, (await runActions(app, draft(web.id), tick, "定时"))[0].runId!).input;
    expect(toWeb).toMatchObject({ threadId: web.id, lark: { chats: [], draft: false } });
  });
  it("judges a conversation once: appended messages and history pages follow the decision", () => {
    const app = setup();
    const chat = { spaceId: "personal", kind: "chat" as const, uri: "lark:oc_a", title: "群", text: "第一条", archive: true, meta: { chatId: "oc_a" } };
    const live = upsertSource(app, chat);
    expect(sourceRoute(app, live.id)?.pending).toBe(1);
    // The archivist kept it in personal.
    run(app.db, "update source_routes set pending=0, decision_hash=(select hash from sources where id=?) where source_id=?", live.id, live.id);
    run(app.db, "delete from runs");
    upsertSource(app, { ...chat, text: "第一条\n第二条" });
    const page = upsertSource(app, { ...chat, uri: "lark:oc_a@2026-07", title: "群（历史）", text: "旧消息", meta: { chatId: "oc_a", history: true } });
    expect(sourceRoute(app, live.id)?.pending).toBe(0);
    expect(sourceRoute(app, page.id)).toMatchObject({ pending: 0, mode: "fallback" });
    expect(listRuns(app, { kind: "archive" })).toHaveLength(0);
    // Moved to a project by the AI: later pages of that chat land there directly.
    moveSource(app, live.id, "project-a", "项目 A 的群", "ai");
    const later = upsertSource(app, { ...chat, uri: "lark:oc_a@2026-08", title: "群（历史）", text: "更旧", meta: { chatId: "oc_a", history: true } });
    expect(getSource(app, later.id).spaceId).toBe("project-a");
  });
  it("merges archive judgements into any waiting run and repacks an old queue", () => {
    const app = setup();
    const ids = Array.from({ length: 45 }, (_, i) => upsertSource(app, { ...material, uri: `doc-${i}`, title: `材料 ${i}` }).id);
    for (const id of ids) queueArchive(app, id);
    const sizes = () => listRuns(app, { kind: "archive", status: "queued" }).map(r => (r.input.sourceIds as string[]).length).sort((a, b) => a - b);
    expect(sizes()).toEqual([5, 40]);
    // An older version created one run per write, with repeats.
    for (const id of [ids[0], ids[0], ids[1]]) createRun(app, { userId: "owner", kind: "archive", spaceId: "personal", title: "判断材料归属", input: { sourceIds: [id] }, lane: "archive:personal" });
    expect(compactArchiveQueue(app)).toBe(3);
    expect(sizes()).toEqual([5, 40]);
  });
  it("lets a new judgement run wait for a batch, unless someone waits on it", () => {
    const app = setup();
    const ids = Array.from({ length: 42 }, (_, i) => upsertSource(app, { ...material, uri: `wait-${i}`, title: `材料 ${i}` }).id);
    for (const r of listRuns(app, { kind: "archive" })) run(app.db, "delete from runs where id = ?", r.id);
    const waits = () => all<{ id: string; not_before: string | null; n: number }>(app.db, "select id, not_before, json_array_length(input, '$.sourceIds') n from runs where kind = 'archive' and status = 'queued' order by created_at, rowid");
    const later = (t: string | null) => !!t && Date.parse(t) > Date.now() + 60_000;
    // Material nothing waits on: one run that holds off for more to join it.
    queueArchive(app, ids[0]);
    queueArchive(app, ids[1]);
    expect(waits()).toHaveLength(1);
    expect(waits()[0].n).toBe(2);
    expect(later(waits()[0].not_before)).toBe(true);
    // Full: it starts now, and the next source opens another waiting run.
    for (const id of ids.slice(2, 40)) queueArchive(app, id);
    expect(waits()[0].n).toBe(40);
    expect(later(waits()[0].not_before)).toBe(false);
    queueArchive(app, ids[40]);
    expect(waits()).toHaveLength(2);
    expect(later(waits()[1].not_before)).toBe(true);
    // The owner asked for one already waiting there: that run starts now.
    queueArchive(app, ids[40], { soon: true });
    expect(later(waits()[1].not_before)).toBe(false);
    // Lines a 整理 handed back, or material a 整理 reads once judged: no waiting.
    for (const r of waits()) run(app.db, "delete from runs where id = ?", r.id);
    queueArchive(app, ids[41], { start: 3 });
    expect(later(waits()[0].not_before)).toBe(false);
    for (const r of waits()) run(app.db, "delete from runs where id = ?", r.id);
    run(app.db, "insert into source_routes(source_id,origin_space,mode,reason,pending,ingest) values(?,?,'fallback','',1,1) on conflict(source_id) do update set pending=1, ingest=1", ids[5], "personal");
    queueArchive(app, ids[5]);
    expect(later(waits()[0].not_before)).toBe(false);
  });
});
