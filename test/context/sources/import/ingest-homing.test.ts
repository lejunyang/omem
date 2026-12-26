import { afterEach, describe, expect, it } from "vitest";
import { setImmediate } from "node:timers/promises";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, getRun, listRuns, runUser, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { setAttention } from "../../../../src/context/sources/intake/attention.ts";
import { saveArchiveRule, sourceRoute } from "../../../../src/context/sources/intake/archive.ts";
import { finishJudging, judgingGate, startJudging } from "../../../../src/context/sources/intake/ingest-homing.ts";
import { getSource, markIngestedTo, upsertSource } from "../../../../src/context/sources/store.ts";
import { vectorIndex } from "../../../../src/context/search/vectors/vectors.ts";
import { testApp } from "../../../helpers.ts";

// Where new material belongs is judged by the 整理 that reads it (src/context/sources/intake/ingest-homing.ts): no
// separate 归属判断 run for it, the judgement before any write about it, nothing written about what
// went elsewhere, nothing lost or judged twice when the run does not finish.
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
async function setup() {
  const app = await testApp();
  apps.push(app);
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project", description: "退款改造" });
  await createSpace(app, { id: "project-b", name: "项目 B", kind: "project" });
  return app;
}
afterEach(async () => {
  apps.splice(0).forEach((a) => a.db.close());
  vectorIndex().clear();
  await setImmediate();
});

const doc = (uri: string, title: string, text = `${title}\n小王负责退款接口改造，周五上线`) => ({ spaceId: "personal", kind: "doc" as const, uri, title, text, archive: true });
const chat = (text: string, from?: number) => ({ spaceId: "personal", kind: "chat" as const, uri: "lark:oc_refund", title: "退款讨论群", text, archive: true, meta: { chatId: "oc_refund", chatKind: "group", ...(from ? { appendedFrom: from } : {}) } });
/** The space's waiting 整理, as the lane starts it. */
async function started(app: Awaited<ReturnType<typeof testApp>>, space = "personal"): Promise<Run> {
  const r = (await listRuns(app, { kind: "ingest", status: "queued" })).find((x) => x.spaceId === space)!;
  await run(app.db, "update runs set status = 'running' where id = ?", r.id);
  return getRun(app, r.id);
}
const reading = (app: Awaited<ReturnType<typeof testApp>>, r: Run, extra: Partial<ToolContext> = {}): ToolContext =>
  ({ userId: "owner", app, runId: r.id, spaceId: r.spaceId!, spaces: [r.spaceId!], writable: [r.spaceId!], tools: null, actor: "agent", role: "ingest", ...extra });
const starts = (r: Run) => (r.input.sourceStarts ?? {}) as Record<string, number>;

describe("整理 judges where new material belongs as it reads it", () => {
  it("starts no 归属判断 run for material 整理 reads; the batch carries it and its evidence", async () => {
    const app = await setup();
    const a = await upsertSource(app, doc("doc/refund", "退款方案"));
    expect(await sourceRoute(app, a.id)).toMatchObject({ pending: 1, mode: "fallback" });
    // A page of project A cites it: evidence the run is given.
    await run(app.db, "insert into pages(id, space_id, slug, title, body, hash, updated_at) values('project-a/refund', 'project-a', 'refund', '退款', '正文', 'h', ?)", new Date().toISOString());
    await run(app.db, "insert into page_cites(page_id, source_id, line_start, line_end, hash) values('project-a/refund', ?, 1, 1, 'h')", a.id);
    await scheduleIngest(app, "personal", [a.id], "飞书文档");
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    const r = await started(app);
    const j = await startJudging(app, r.id, "personal", [a.id], starts(r));
    expect(j.keep).toEqual([a.id]);
    expect(j.candidates).toEqual([expect.objectContaining({ id: a.id, hash: (await getSource(app, a.id)).hash, evidence: { citedBy: [{ space: "project-a", pages: ["refund"] }] } })]);
    expect(j.section).toContain("归属待判断（1 份）");
    expect((await getRun(app, r.id)).input.judge).toEqual([a.id]);
    // Recorded as judged with this evidence: the nightly check does not queue it again for it.
    expect(await one(app.db, "select 1 from archive_evidence where source_id = ?", a.id)).toBeTruthy();
  });

  it("待归属聊天只记录了会话地址时，用会话 id 调档也要先判断归属", async () => {
    const app = await setup();
    const a = await upsertSource(app, { ...chat("周五上线"), meta: {} });
    await scheduleIngest(app, "personal", [a.id]);
    const r = await started(app);
    await startJudging(app, r.id, "personal", [a.id], starts(r));
    const out = await callTool(reading(app, r), "set_reading_pace", { source: "oc_refund", tier: "follow", reason: "周五上线" });
    expect(out.text).toContain("还没判断归属：先用 classify_source");
  });

  it("refuses writes about a source before it is judged; kept, it is read and written about as usual", async () => {
    const app = await setup();
    const a = await upsertSource(app, doc("doc/mine", "周末安排", "周末安排\n周六带孩子去公园"));
    const other = await upsertSource(app, { ...doc("doc/settled", "退款口径"), archive: false });
    await scheduleIngest(app, "personal", [a.id, other.id]);
    const r = await started(app);
    await startJudging(app, r.id, "personal", [a.id, other.id], starts(r));
    const ctx = reading(app, r);
    const memory = { content: "小王负责项目 A 的退款接口改造", kind: "fact", subject: "小王", source_refs: [`src:${a.id}#L1-L2`] };
    for (const [tool, args] of [
      ["remember", memory],
      ["record_findings", { findings: [{ kind: "info", summary: "周末安排", refs: [`src:${a.id}#L2`] }] }],
      ["set_source_attention", { level: "focus", reason: "本人的工作依据", ids: [a.id] }],
    ] as const) {
      const out = await callTool(ctx, tool, args);
      expect(out.isError, tool).toBe(true);
      expect(out.text, tool).toContain("还没判断归属：先用 classify_source");
    }
    expect(await judgingGate(app, r.id, "personal", "upsert_item", { title: "跟进", source_refs: [`src:${a.id}#L1`] })).toContain("还没判断归属");
    // Writes about the rest of the batch are not held up.
    expect(await judgingGate(app, r.id, "personal", "upsert_item", { title: "跟进", source_refs: [`src:${other.id}#L1`] })).toBeNull();
    // Only what the batch lists can be judged here.
    expect((await callTool(ctx, "classify_source", { source_id: other.id, hash: (await getSource(app, other.id)).hash, space: "personal", reason: "个人", verdict: "personal" })).isError).toBe(true);
    const kept = await callTool(ctx, "classify_source", { source_id: a.id, hash: (await getSource(app, a.id)).hash, space: "personal", reason: "家里的安排", verdict: "personal" });
    expect(kept).toMatchObject({ isError: false });
    expect(kept.text).toContain("接着照常整理");
    expect(await sourceRoute(app, a.id)).toMatchObject({ pending: 0, verdict: "personal", decision_hash: (await getSource(app, a.id)).hash });
    expect(await judgingGate(app, r.id, "personal", "remember", memory)).toBeNull();
    expect((await callTool(ctx, "set_source_attention", { level: "focus", reason: "本人的安排", ids: [a.id] })).isError).toBe(false);
    // Judged, it is not judged again: a second call is refused.
    expect((await callTool(ctx, "classify_source", { source_id: a.id, hash: (await getSource(app, a.id)).hash, space: "project-a", reason: "x", verdict: "business" })).isError).toBe(true);
    expect((await finishJudging(app, r.id, "personal", starts(r))).size).toBe(0);
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
  });

  it("files a source elsewhere: nothing more written about it here, that space's 整理 reads it from the same line, told why", async () => {
    const app = await setup();
    const first = await upsertSource(app, chat("（om_1）小王：退款接口周五上线 (om_1)\n（om_2）小林：好 (om_2)"));
    await markIngestedTo(app, first.id);
    const c = await upsertSource(app, chat("（om_1）小王：退款接口周五上线 (om_1)\n（om_2）小林：好 (om_2)\n（om_3）小王：项目 A 的灰度改到下周 (om_3)", 3));
    await scheduleIngest(app, "personal", [c.id], "飞书新消息");
    const r = await started(app);
    expect(starts(r)[c.id]).toBe(3);
    await startJudging(app, r.id, "personal", [c.id], starts(r));
    // The handler takes the chat's lines as read by this run when it starts.
    await markIngestedTo(app, c.id);
    const ctx = reading(app, r);
    const filed = await callTool(ctx, "classify_source", { source_id: c.id, hash: (await getSource(app, c.id)).hash, space: "project-a", reason: "群里谈的都是项目 A 的退款接口和灰度", verdict: "business" });
    expect(filed.isError, filed.text).toBe(false);
    expect(filed.text).toContain("这次不再为它写");
    expect((await getSource(app, c.id)).spaceId).toBe("project-a");
    expect(JSON.parse((await one<{ detail: string }>(app.db, "select detail from source_moves where source_id = ? order by id desc limit 1", c.id))!.detail)).toMatchObject({ judgedIn: "ingest", run: r.id });
    for (const args of [{ findings: [{ kind: "progress", summary: "灰度改期", refs: [`src:${c.id}#L3`] }] }, { level: "focus", reason: "x", chat_id: "oc_refund" }]) {
      const out = await callTool(ctx, "findings" in args ? "record_findings" : "set_source_attention", args);
      expect(out.isError).toBe(true);
      expect(out.text).toContain("已归到空间 project-a");
    }
    // Project A's 整理 reads it from line 3, not from where this run's cursor left it, with the reason.
    const there = (await listRuns(app, { kind: "ingest", status: "queued" })).find((x) => x.spaceId === "project-a")!;
    expect(there.input).toMatchObject({ sourceIds: [c.id], sourceStarts: { [c.id]: 3 } });
    expect(JSON.stringify(there.input)).toContain("群里谈的都是项目 A 的退款接口和灰度");
    // What this run did not read for: left out of what it records as read; nothing goes to the 归属判断 run.
    expect([...await finishJudging(app, r.id, "personal", starts(r))]).toEqual([c.id]);
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    // A restart puts the run back with the chat in its batch: it is not read here, and writes about it stay refused.
    const again = await startJudging(app, r.id, "personal", [c.id], starts(r));
    expect(again.keep).toEqual([]);
    expect((await getRun(app, r.id)).input.judge).toEqual([c.id]);
    expect(await judgingGate(app, r.id, "personal", "remember", { source_refs: [`src:${c.id}#L3`] })).toContain("已归到空间 project-a");
  });

  it("applies settings and rules again when it starts: what they place now is filed without a judgement", async () => {
    const app = await setup();
    const a = await upsertSource(app, doc("doc/a", "项目 B 周会"));
    await scheduleIngest(app, "personal", [a.id]);
    await saveArchiveRule(app, { name: "项目 B", description: "", target: "project-b", enabled: true, conditions: { field: "title", op: "contains", value: "项目 B" } });
    const r = await started(app);
    const j = await startJudging(app, r.id, "personal", [a.id], starts(r));
    expect(j).toMatchObject({ keep: [], candidates: [] });
    expect((await getSource(app, a.id)).spaceId).toBe("project-b");
    expect((await listRuns(app, { kind: "ingest", status: "queued" })).find((x) => x.spaceId === "project-b")?.input.sourceIds).toEqual([a.id]);
  });

  it("a run that does not finish leaves what it did not judge waiting: judged once by the 归属判断 run, then read from the same line", async () => {
    const app = await setup();
    const c = await upsertSource(app, chat("（om_1）小王：退款接口周五上线 (om_1)\n（om_2）小林：好 (om_2)", 2));
    await scheduleIngest(app, "personal", [c.id]);
    const r = await started(app);
    await startJudging(app, r.id, "personal", [c.id], starts(r));
    await markIngestedTo(app, c.id);
    // The agent failed (or was cancelled) before judging.
    expect([...await finishJudging(app, r.id, "personal", starts(r))]).toEqual([c.id]);
    await run(app.db, "update runs set status = 'failed' where id = ?", r.id);
    expect(await sourceRoute(app, c.id)).toMatchObject({ pending: 1, ingest: 1 });
    const archive = await listRuns(app, { kind: "archive" });
    expect(archive).toHaveLength(1);
    expect(archive[0].input).toMatchObject({ sourceIds: [c.id], starts: { [c.id]: 2 } });
    // New lines meanwhile wait for that judgement: no 整理 judges it as well.
    await upsertSource(app, chat("（om_1）小王：退款接口周五上线 (om_1)\n（om_2）小林：好 (om_2)\n（om_3）小王：灰度下周 (om_3)", 3));
    expect(await scheduleIngest(app, "personal", [c.id])).toBeNull();
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(1);
    // The 归属判断 run judges it (kept), then 整理 reads it from line 2, where the failed run started.
    const ctx: ToolContext = { userId: "owner", app, runId: archive[0].id, spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "archivist" };
    expect((await callTool(ctx, "classify_source", { source_id: c.id, hash: (await getSource(app, c.id)).hash, space: "personal", reason: "多个主题混杂的群", verdict: "personal" })).isError).toBe(false);
    await __testHandlers.get("archive")!({ app, run: await getRun(app, archive[0].id), signal: new AbortController().signal, event() {}, output() {} });
    const next = (await listRuns(app, { kind: "ingest", status: "queued" })).find((x) => x.spaceId === "personal")!;
    expect(next.input).toMatchObject({ sourceIds: [c.id], sourceStarts: { [c.id]: 2 } });
    expect(await sourceRoute(app, c.id)).toMatchObject({ pending: 0, ingest: 0 });
    // Not judged again there.
    const r2 = await started(app);
    expect((await startJudging(app, r2.id, "personal", [c.id], starts(r2))).candidates).toEqual([]);
  });

  it("in a member's personal space, files the member's documents only into team spaces that member may capture into", async () => {
    const app = await setup();
    await createUser(app, { name: "小安", id: "ann" });
    await addMember(app, "project-a", "ann", "editor");
    await addMember(app, "project-b", "ann", "reader");
    const d = (name: string) => upsertSource(app, { archive: true, spaceId: "personal-ann", kind: "doc", uri: `https://tenant.larkoffice.com/docx/${name}`, title: `项目 A ${name}`, text: `# 项目 A ${name}\n\n按已发货的行对账。\n`, meta: { via: "lark-cli", documentId: `doc_${name}`, capturedBy: "ann" } });
    const [a, b] = [await d("甲"), await d("乙")];
    await scheduleIngest(app, "personal-ann", [a.id, b.id]);
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    const r = await started(app, "personal-ann");
    expect(await runUser(app, r.id)).toBe("ann");
    const j = await startJudging(app, r.id, "personal-ann", [a.id, b.id], starts(r));
    expect(j.candidates[0]).toMatchObject({ member: "小安", stay: "personal-ann", allowed: ["project-a"] });
    const ctx = reading(app, r, { userId: "ann" });
    const classify = async (id: string, space: string) => callTool(ctx, "classify_source", { source_id: id, hash: (await getSource(app, id)).hash, space, reason: "讲的是项目 A 的对账口径", verdict: space.startsWith("personal") ? "personal" : "business" });
    // A space the member only reads: refused.
    expect((await classify(a.id, "project-b")).isError).toBe(true);
    expect((await getSource(app, a.id)).spaceId).toBe("personal-ann");
    expect((await classify(a.id, "project-a")).isError).toBe(false);
    expect((await getSource(app, a.id)).spaceId).toBe("project-a");
    // “personal” means where it is.
    expect((await classify(b.id, "personal")).isError).toBe(false);
    expect((await getSource(app, b.id)).spaceId).toBe("personal-ann");
    expect(await sourceRoute(app, b.id)).toMatchObject({ pending: 0, verdict: "personal" });
  });
});

describe("material 整理 does not read is still judged", () => {
  it("goes to the 归属判断 run: a space with automatic 整理 off, “only searchable” or “ignore”", async () => {
    const app = await setup();
    const kept = await upsertSource(app, doc("doc/ref", "旧方案"));
    expect(await listRuns(app, { kind: "archive" })).toHaveLength(0);
    await setAttention(app, [kept.id], "reference", "owner");
    await scheduleIngest(app, "personal", [kept.id]);
    expect(await listRuns(app, { kind: "ingest" })).toHaveLength(0);
    expect((await listRuns(app, { kind: "archive" }))[0]?.input.sourceIds).toEqual([kept.id]);
    await updateSpace(app, "personal", { settings: { autoIngest: false } });
    const off = await upsertSource(app, doc("doc/off", "排期"));
    expect((await listRuns(app, { kind: "archive" }))[0]?.input.sourceIds).toEqual([kept.id, off.id]);
  });
});
