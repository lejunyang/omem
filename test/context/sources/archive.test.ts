import { seqMap } from "../../../src/core/seq.ts";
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

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function setup() {
  const app = await testApp(); apps.push(app);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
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
    const app = await setup();
    const invalid = { ...rule, conditions: { field: "kind", op: "equals", value: "document" } };
    await expect(() => saveArchiveRule(app, invalid)).rejects.toThrow("doc");
    const r = await createRun(app, { userId: "owner", kind: "archive-rule-draft", spaceId: "personal", title: "归档草稿" });
    const ctx: ToolContext = { userId: "owner", app, runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "archive-rule-writer" };
    expect((await callTool(ctx, "propose_archive_rule", invalid)).isError).toBe(true);
    expect((await getRun(app, r.id)).output.rule).toBeUndefined();
    expect((await callTool(ctx, "propose_archive_rule", { ...invalid, conditions: { field: "kind", op: "in", value: ["doc", "note"] } })).isError).toBe(false);
    expect((await getRun(app, r.id)).output.rule).toMatchObject({ enabled: false, conditions: { value: ["doc", "note"] } });
  });
  it("groups waiting material by final space when rules resolve it as its 整理 starts", async () => {
    const app = await setup();
    const a = await upsertSource(app, material);
    const b = await upsertSource(app, { ...material, uri: "second" });
    const c = await upsertSource(app, { ...material, uri: "third", title: "项目 B 设计" });
    // Waiting to be judged, they go into the space's 整理 like any other material: no 归属判断 run.
    await scheduleIngest(app, "personal", [a.id, b.id, c.id]);
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    await saveArchiveRule(app, rule);
    await saveArchiveRule(app, { ...rule, target: "project-b", conditions: { field: "title", op: "contains", value: "项目 B" } });
    const ingest = (await listRuns(app, { kind: "ingest" }))[0];
    await run(app.db, "update runs set status='running' where id=?", ingest.id);
    // Rules win when it starts: everything is filed, nothing is left to read here (no AI needed).
    const out = await __testHandlers.get("ingest")!({ app, run: ingest, signal: new AbortController().signal, event() {}, output() {} });
    expect(out).toMatchObject({ quiet: true });
    const ingests = await listRuns(app, { kind: "ingest", status: "queued" });
    expect(ingests).toHaveLength(2);
    expect(ingests.find(r => r.spaceId === "project-a")?.input.sourceIds).toEqual([a.id, b.id]);
    expect(ingests.find(r => r.spaceId === "project-b")?.input.sourceIds).toEqual([c.id]);
    expect(await seqMap([a, b, c], async s => (await sourceRoute(app, s.id))?.pending)).toEqual([0, 0, 0]);
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
  });
  it("routes automatically captured text attachments while preserving explicit imports", async () => {
    const app = await setup();
    await saveArchiveRule(app, rule);
    const file = join(app.home, "项目 A 说明.md");
    writeFileSync(file, "# 项目 A\n离线编辑功能的说明。");
    const captured = await importFile(app, "personal", file, { user: "owner", uri: "attachment:auto", archive: true });
    const manual = await importFile(app, "personal", file, { user: "owner", uri: "attachment:manual" });
    expect((await getSource(app, captured!.id)).spaceId).toBe("project-a");
    expect((await sourceRoute(app, captured!.id))?.mode).toBe("rule");
    expect((await getSource(app, manual!.id)).spaceId).toBe("personal");
    expect((await sourceRoute(app, manual!.id))?.mode).toBe("manual");
  });
  it("rejects removed opaque fields, disables legacy rules as a whole, and matches readable channel choices", async () => {
    const app = await setup();
    for (const field of ["meta.chatId", "meta.wikiSpaceId", "meta.wikiNodeToken", "meta.wikiParentNodeToken", "meta.parentUrl", "meta.via", "meta.author"]) {
      await expect(() => saveArchiveRule(app, { ...rule, conditions: { field, op: "equals", value: "opaque" } })).rejects.toThrow();
    }
    await run(app.db, "insert into archive_rules(id,body) values(?,?)", "legacy", JSON.stringify({ ...rule, conditions: { any: [{ field: "title", op: "contains", value: "项目 A" }, { field: "meta.chatId", op: "equals", value: "opaque" }] } }));
    expect((await listArchiveRules(app))[0]).toMatchObject({ enabled: false, conditions: null, migrationNote: expect.any(String) });
    expect((await getSource(app, (await upsertSource(app, material)).id)).spaceId).toBe("personal");
    const condition = { field: "channel", op: "equals", value: "lark" } as const;
    expect(matchesArchive(condition, { ...material, uri: "lark:chat" })).toBe(true);
    expect(matchesArchive(condition, { ...material, uri: "https://tenant.larkoffice.com/wiki/Example" })).toBe(true);
    expect(matchesArchive(condition, { ...material, uri: "https://larkoffice.com.example.com/doc" })).toBe(false);
    await expect(() => saveArchiveRule(app, { ...rule, conditions: { field: "channel", op: "equals", value: "lark-cli" } })).rejects.toThrow();
  });

  it("routes by first enabled rule without an AI run and respects explicit imports and bindings", async () => {
    const app = await setup();
    const first = await saveArchiveRule(app, rule);
    const second = await saveArchiveRule(app, { ...rule, target: "project-b", enabled: false });
    await saveArchiveRule(app, { ...second, enabled: true }, second.id);
    await saveArchiveRule(app, { ...first, description: "修改不改变创建顺序" }, first.id);
    const s = await upsertSource(app, material);
    expect((await getSource(app, s.id)).spaceId).toBe("project-a");
    expect((await sourceRoute(app, s.id))?.mode).toBe("rule");
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    expect((await getSource(app, (await upsertSource(app, { ...material, uri: "manual", archive: false })).id)).spaceId).toBe("personal");
    expect((await getSource(app, (await upsertSource(app, { ...material, uri: "bound", spaceId: "project-b" })).id)).spaceId).toBe("project-b");
    await setChatSettings(app, "lark-watch", "oc_example", { spaceId: "project-b" });
    expect(await captureSpace(app, "lark", "oc_example", "owner")).toBe("project-b");
    await setChatSettings(app, "lark", "oc_example", { spaceId: "personal" });
    expect((await getSource(app, (await upsertSource(app, { ...material, uri: "lark:oc_example", kind: "chat", meta: { chatId: "oc_example" } })).id)).spaceId).toBe("personal");
  });
  it("matches rules in the order the owner sets and refuses a stale order", async () => {
    const app = await setup();
    const first = await saveArchiveRule(app, rule);
    const second = await saveArchiveRule(app, { ...rule, target: "project-b" });
    await expect(() => orderArchiveRules(app, [second.id])).rejects.toThrow("刷新");
    expect((await orderArchiveRules(app, [second.id, first.id])).map((r) => r.id)).toEqual([second.id, first.id]);
    expect((await getSource(app, (await upsertSource(app, material)).id)).spaceId).toBe("project-b");
  });

  it("keeps IDs, citation rows, chunk positions and vectors when moving; reimports update the same original", async () => {
    const app = await setup();
    const s = await upsertSource(app, material);
    const before = await all<{ id: number; line_start: number; line_end: number }>(app.db, "select id,line_start,line_end from chunks where source_id=?", s.id);
    const vec = new Float32Array([1, 0]);
    await run(app.db, "update chunks set embedding=? where source_id=?", Buffer.from(vec.buffer), s.id);
    await run(app.db, "insert into page_cites(page_id,source_id,line_start,line_end,hash) values(?,?,?,?,?)", "personal/notes", s.id, 1, 1, (await getSource(app, s.id)).hash);
    await vectorIndex().prepare(app, ["personal", "project-a"]);
    expect(await vectorIndex().search(app, vec, ["personal"], 5)).toHaveLength(before.length);
    await moveSource(app, s.id, "project-a", "本人确认归属");
    expect(await sourceText(app, s.id)).toBe(material.text);
    expect(await all(app.db, "select id,line_start,line_end from chunks where source_id=?", s.id)).toEqual(before);
    expect(await one(app.db, "select source_id from page_cites where page_id='personal/notes'")).toMatchObject({ source_id: s.id });
    await vectorIndex().prepare(app, ["personal", "project-a"]);
    expect(await vectorIndex().search(app, vec, ["personal"], 5)).toHaveLength(0);
    expect(await vectorIndex().search(app, vec, ["project-a"], 5)).toHaveLength(before.length);
    const updated = await upsertSource(app, { ...material, text: "接口设计已更新" });
    expect(updated.id).toBe(s.id);
    expect((await getSource(app, s.id)).spaceId).toBe("project-a");
    expect(await all(app.db, "select id from sources where uri=?", material.uri)).toHaveLength(1);
    expect(await archiveHistory(app, s.id)).toHaveLength(1);
  });

  it("retains personal until classification, batches candidates and delays ingest to their final spaces", async () => {
    const app = await setup();
    const a = await upsertSource(app, material);
    const b = await upsertSource(app, { ...material, uri: "b" });
    // Nothing asked for 整理 (which judges what it reads): a while later the 归属判断 run takes them.
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    expect(await adoptPending(app, 0)).toBe(2);
    const runs = await listRuns(app, { kind: "archive" });
    expect(runs).toHaveLength(1);
    expect(runs[0].input.sourceIds).toEqual([a.id, b.id]);
    expect((await getSource(app, a.id)).spaceId).toBe("personal");
    expect(await scheduleIngest(app, "personal", [a.id, b.id])).toBeNull();
    expect((await sourceRoute(app, a.id))?.ingest).toBe(1);
    const ctx: ToolContext = { userId: "owner", app, runId: runs[0].id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "archivist" };
    expect((await callTool(ctx, "classify_source", { source_id: a.id, hash: (await getSource(app, a.id)).hash, space: "project-a", reason: "项目目标一致" })).isError).toBe(false);
    const ingest = await scheduleIngest(app, "personal", [a.id]);
    expect(ingest?.spaceId).toBe("project-a");
    expect((await callTool(ctx, "classify_source", { source_id: b.id, hash: (await getSource(app, b.id)).hash, space: "personal", reason: "混合主题" })).isError).toBe(false);
    await run(app.db, "update runs set status='done' where id=?", runs[0].id);
    await upsertSource(app, { ...material, uri: "b" });
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(1);
  });

  it("previews historical rules and refuses stale, pinned or conflicting moves without losing data", async () => {
    const app = await setup();
    const a = await upsertSource(app, { ...material, archive: false });
    await run(app.db, "delete from source_routes where source_id=?", a.id);
    const r = await saveArchiveRule(app, rule);
    const rows = await previewArchive(app, "personal");
    expect(rows[0]).toMatchObject({ id: a.id, target: "project-a", ruleId: r.id });
    await upsertSource(app, { ...material, archive: false, text: "更新正文" });
    expect((await applyArchivePreview(app, "personal", [{ id: a.id, hash: rows[0].hash, ruleId: r.id, ruleVersion: rows[0].ruleVersion!, target: rows[0].target }]))[0].ok).toBe(false);
    const fresh = (await previewArchive(app, "personal"))[0];
    await saveArchiveRule(app, { ...rule, target: "project-b" }, r.id);
    expect((await applyArchivePreview(app, "personal", [{ id: a.id, hash: fresh.hash, ruleId: r.id, ruleVersion: fresh.ruleVersion!, target: fresh.target }]))[0].ok).toBe(false);
    await saveArchiveRule(app, rule, r.id);
    await upsertSource(app, { ...material, archive: false, spaceId: "project-a" });
    expect((await applyArchivePreview(app, "personal", [{ id: a.id, hash: fresh.hash, ruleId: r.id, ruleVersion: fresh.ruleVersion!, target: fresh.target }]))[0].ok).toBe(false);
    expect((await getSource(app, a.id)).spaceId).toBe("personal");
    expect(await sourceText(app, a.id)).toBe("更新正文");
    await moveSource(app, a.id, "project-b", "本人手动归属");
    expect((await previewArchive(app, "project-b"))[0].reason).toBe("已手动指定或绑定");
  });

  it("rechecks rules and permission scopes before the AI can move material", async () => {
    const app = await setup();
    const a = await upsertSource(app, material);
    await adoptPending(app, 0);
    const runId = (await listRuns(app, { kind: "archive" }))[0].id;
    const args = { source_id: a.id, hash: (await getSource(app, a.id)).hash, space: "project-a", reason: "相关" };
    const ctx: ToolContext = { userId: "owner", app, runId, spaceId: "personal", spaces: ["personal"], tools: null, actor: "agent", role: "archivist" };
    expect((await callTool(ctx, "classify_source", args)).isError).toBe(true);
    expect((await callTool({ ...ctx, spaces: null, role: "assistant" }, "classify_source", args)).isError).toBe(true);
    const outside = await upsertSource(app, { ...material, archive: false, uri: "outside" });
    expect((await callTool({ ...ctx, spaces: null }, "classify_source", { ...args, source_id: outside.id })).isError).toBe(true);
    await saveArchiveRule(app, { ...rule, target: "project-b" });
    expect((await callTool({ ...ctx, spaces: null }, "classify_source", args)).isError).toBe(true);
    expect((await getSource(app, a.id)).spaceId).toBe("personal");
    await upsertSource(app, material);
    expect((await getSource(app, a.id)).spaceId).toBe("project-b");
  });

  it("keeps chat message IDs and positions across a binding change and subsequent capture", async () => {
    const app = await setup();
    const message = { message_id: "om_example", create_time: "1000", msg_type: "text", content: JSON.stringify({ text: "项目 A 的进展" }), sender: { id: "ou_example", name: "小王" } };
    await persistChatMessages(app, { chatId: "oc_example", spaceId: "personal", name: "讨论群", messages: [message] });
    const before = (await one<{ source_id: string; line: number }>(app.db, "select source_id,line from lark_messages where message_id=?", message.message_id))!;
    await setChatSettings(app, "lark", "oc_example", { spaceId: "project-b" });
    await persistChatMessages(app, { chatId: "oc_example", spaceId: "project-b", name: "讨论群", messages: [message, { ...message, message_id: "om_next", create_time: "2000" }] });
    expect((await getSource(app, before.source_id)).spaceId).toBe("project-b");
    expect(await one(app.db, "select source_id,line from lark_messages where message_id=?", message.message_id)).toEqual(before);
    expect(await all(app.db, "select id from sources where uri='lark:oc_example'")).toHaveLength(1);
    expect(await captureSpace(app, "lark", "oc_example", "owner")).toBe("project-b");
    expect((await resolveThread(app, { channel: "lark", chatId: "oc_example", userId: "owner" })).thread.spaceId).toBe("project-b");
  });

  it("reimports moved linked documents by alias without duplicating their identity", async () => {
    const app = await setup();
    testLarkConfig(app).capture.docLinkDepth = 0;
    let rev = 1;
    setLarkCliForTests(async () => ({ data: { document: { content: `<title>项目 A 设计</title>\n第 ${rev} 版`, revision_id: String(rev) } } }));
    const url = "https://tenant.larkoffice.com/docx/Example";
    const a = await importLarkDocument(app, "personal", url, { archive: true });
    await moveSource(app, a.id, "project-a", "属于项目 A", "ai");
    rev++;
    const b = await importLarkDocument(app, "personal", url, { archive: true });
    expect(b.id).toBe(a.id);
    expect((await getSource(app, b.id)).spaceId).toBe("project-a");
    expect(await sourceText(app, b.id)).toContain("第 2 版");
    expect(await all(app.db, "select id from sources where uri=?", url)).toHaveLength(1);
  });
});

describe("task rule context", () => {
  it("uses the main assistant and retains the schedule creation space and reply destination", async () => {
    const app = await setup();
    const t = await createThread(app, { channel: "lark", key: "oc_daily#omt_topic", spaceId: "project-a", userId: "owner" });
    const r = await saveRule(app, { name: "每日摘要", description: "每天总结本项目", spaceId: "project-a", conversationId: t.id, trigger: { event: "schedule", cron: "0 18 * * *" }, actions: [{ type: "agent", reply: "auto" }] });
    expect((await getRule(app, r.id)).spaceId).toBe("project-a");
    const results = await runActions(app, r, { key: "tick", kind: "schedule", at: new Date().toISOString(), via: "schedule" }, "定时");
    const task = await getRun(app, results[0].runId!);
    expect(task.spaceId).toBe("project-a");
    expect(task.input).toMatchObject({ spec: "assistant", threadId: t.id, assistantScope: { spaces: ["project-a"] }, lark: { chats: ["oc_daily"], draft: false } });
    expect(await listRuns(app, { spaceId: "personal" })).toHaveLength(0);
    expect(await listRuns(app, { spaceId: "project-a" })).toHaveLength(1);
  });
  it("sends a scheduled draft to the chosen Feishu topic and answers a web conversation directly", async () => {
    const app = await setup();
    const lark = await createThread(app, { channel: "lark", key: "oc_daily#omt_topic", spaceId: "project-a", userId: "owner" });
    const web = await createThread(app, { channel: "web", spaceId: "project-a", userId: "owner" });
    const tick = { key: "tick", kind: "schedule" as const, at: new Date().toISOString(), via: "schedule" as const };
    const draft = (conversationId: string) => saveRule(app, { name: "每日摘要", description: "每天总结", spaceId: "project-a", conversationId, trigger: { event: "schedule", cron: "0 18 * * *" }, actions: [{ type: "agent", reply: "draft" }] });
    const toLark = (await getRun(app, (await runActions(app, await draft(lark.id), tick, "定时"))[0].runId!)).input;
    expect(toLark).toMatchObject({ conversationId: lark.id, lark: { chats: ["oc_daily"], draft: true } });
    expect(toLark).not.toHaveProperty("threadId");
    const toWeb = (await getRun(app, (await runActions(app, await draft(web.id), tick, "定时"))[0].runId!)).input;
    expect(toWeb).toMatchObject({ threadId: web.id, lark: { chats: [], draft: false } });
  });
  it("judges a conversation once: appended messages and history pages follow the decision", async () => {
    const app = await setup();
    const chat = { spaceId: "personal", kind: "chat" as const, uri: "lark:oc_a", title: "群", text: "第一条", archive: true, meta: { chatId: "oc_a" } };
    const live = await upsertSource(app, chat);
    expect((await sourceRoute(app, live.id))?.pending).toBe(1);
    // The archivist kept it in personal.
    await run(app.db, "update source_routes set pending=0, decision_hash=(select hash from sources where id=?) where source_id=?", live.id, live.id);
    await run(app.db, "delete from runs");
    await upsertSource(app, { ...chat, text: "第一条\n第二条" });
    const page = await upsertSource(app, { ...chat, uri: "lark:oc_a@2026-07", title: "群（历史）", text: "旧消息", meta: { chatId: "oc_a", history: true } });
    expect((await sourceRoute(app, live.id))?.pending).toBe(0);
    expect(await sourceRoute(app, page.id)).toMatchObject({ pending: 0, mode: "fallback" });
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    // Moved to a project by the AI: later pages of that chat land there directly.
    await moveSource(app, live.id, "project-a", "项目 A 的群", "ai");
    const later = await upsertSource(app, { ...chat, uri: "lark:oc_a@2026-08", title: "群（历史）", text: "更旧", meta: { chatId: "oc_a", history: true } });
    expect((await getSource(app, later.id)).spaceId).toBe("project-a");
  });
  it("merges archive judgements into any waiting run and repacks an old queue", async () => {
    const app = await setup();
    const ids = await seqMap(Array.from({ length: 45 }), async (_, i) => (await upsertSource(app, { ...material, uri: `doc-${i}`, title: `材料 ${i}` })).id);
    for (const id of ids) await queueArchive(app, id);
    const sizes = async () => (await listRuns(app, { kind: "archive", status: "queued" })).map(r => (r.input.sourceIds as string[]).length).sort((a, b) => a - b);
    expect(await sizes()).toEqual([5, 40]);
    // An older version created one run per write, with repeats.
    for (const id of [ids[0], ids[0], ids[1]]) await createRun(app, { userId: "owner", kind: "archive", spaceId: "personal", title: "判断材料归属", input: { sourceIds: [id] }, lane: "archive:personal" });
    expect(await compactArchiveQueue(app)).toBe(3);
    expect(await sizes()).toEqual([5, 40]);
  });
  it("lets a new judgement run wait for a batch, unless someone waits on it", async () => {
    const app = await setup();
    const ids = await seqMap(Array.from({ length: 42 }), async (_, i) => (await upsertSource(app, { ...material, uri: `wait-${i}`, title: `材料 ${i}` })).id);
    for (const r of await listRuns(app, { kind: "archive" })) await run(app.db, "delete from runs where id = ?", r.id);
    const waits = () => all<{ id: string; not_before: string | null; n: number }>(app.db, "select id, not_before, json_array_length(input, '$.sourceIds') n from runs where kind = 'archive' and status = 'queued' order by created_at, rowid");
    const later = (t: string | null) => !!t && Date.parse(t) > Date.now() + 60_000;
    // Material nothing waits on: one run that holds off for more to join it.
    await queueArchive(app, ids[0]);
    await queueArchive(app, ids[1]);
    expect(await waits()).toHaveLength(1);
    expect((await waits())[0].n).toBe(2);
    expect(later((await waits())[0].not_before)).toBe(true);
    // Full: it starts now, and the next source opens another waiting run.
    for (const id of ids.slice(2, 40)) await queueArchive(app, id);
    expect((await waits())[0].n).toBe(40);
    expect(later((await waits())[0].not_before)).toBe(false);
    await queueArchive(app, ids[40]);
    expect(await waits()).toHaveLength(2);
    expect(later((await waits())[1].not_before)).toBe(true);
    // The owner asked for one already waiting there: that run starts now.
    await queueArchive(app, ids[40], { soon: true });
    expect(later((await waits())[1].not_before)).toBe(false);
    // Lines a 整理 handed back, or material a 整理 reads once judged: no waiting.
    for (const r of await waits()) await run(app.db, "delete from runs where id = ?", r.id);
    await queueArchive(app, ids[41], { start: 3 });
    expect(later((await waits())[0].not_before)).toBe(false);
    for (const r of await waits()) await run(app.db, "delete from runs where id = ?", r.id);
    await run(app.db, "insert into source_routes(source_id,origin_space,mode,reason,pending,ingest) values(?,?,'fallback','',1,1) on conflict(source_id) do update set pending=1, ingest=1", ids[5], "personal");
    await queueArchive(app, ids[5]);
    expect(later((await waits())[0].not_before)).toBe(false);
  });
});
