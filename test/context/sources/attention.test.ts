import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { broughtBy, countDigest, createDigestJob, getDigestJob, listDigestJobs, ownerChoices, queueNextBatch, setDigestStatus, updateDigestJob } from "../../../src/context/memory/digest.ts";
import { __testHandlers, addRunEvent, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { all, run, dbLater } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { search } from "../../../src/context/search/search.ts";
import {
  addSourceNote, applyAttentionRulesToExisting, levelCounts, levelOf, saveAttentionRule, selectSources, setAttention, sourceNotes,
} from "../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());
await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });

const doc = async (uri: string, title: string, text: string, meta: Record<string, unknown> = {}) => (await upsertSource(app, { spaceId: "proj", kind: "doc", uri, title, text, meta })).id;
const current = await doc("lark:doc-v2", "退款方案 v2", "# 退款规则\n退款金额按已发货行计算，不含运费。\n审批：组长审批即可。");
const old = await doc("lark:doc-v1", "退款方案 v1", "# 退款规则\n退款金额按订单总额计算。\n# 审批\n退款审批要经过财务复核。", { wikiPath: "项目 A / 历史归档" });
const noise = await doc("lark:tpl", "周报模板", "# 退款\n（待填写）退款金额");

describe("how much a source matters", () => {
  it("ranks focus up, reference down, and leaves ignore out of search", async () => {
    const before = (await search(app, "退款金额", { userId: "owner", spaces: ["proj"] })).map((h) => h.sourceId);
    expect(before).toContain(noise);
    await setAttention(app, [noise], "ignore", "owner");
    await setAttention(app, [old], "reference", "agent");
    await setAttention(app, [current], "focus", "agent");
    const hits = await search(app, "退款金额", { userId: "owner", spaces: ["proj"] });
    expect(hits.map((h) => h.sourceId)).not.toContain(noise);
    expect(hits[0].sourceId).toBe(current);
    expect(hits.find((h) => h.sourceId === old)?.attention).toBe("reference");
    expect((await search(app, "退款金额", { userId: "owner", spaces: ["proj"], includeIgnored: true })).map((h) => h.sourceId)).toContain(noise);
    expect(await levelCounts(app, null, "proj")).toEqual({ focus: 1, normal: 0, reference: 1, ignore: 1 });
  });

  it("never lets an agent or a rule undo the owner's choice", async () => {
    expect(await setAttention(app, [noise], "focus", "agent")).toEqual({ changed: 0, kept: 1 });
    expect(await levelOf(app, noise)).toEqual({ level: "ignore", by: "owner" });
    expect((await setAttention(app, [old], "normal", "owner")).changed).toBe(1);
    expect(await levelOf(app, old)).toEqual({ level: "normal", by: "owner" });
    expect((await setAttention(app, [old], "reference", "owner")).changed).toBe(1);
  });

  it("notes say which part is outdated and what to read instead; search and read_source carry them", async () => {
    await addSourceNote(app, { sourceId: old, lineStart: 4, lineEnd: 4, kind: "outdated", note: "现在组长审批即可", ref: `src:${current}#L3-L3`, by: "agent" });
    const hit = (await search(app, "财务复核", { userId: "owner", spaces: ["proj"] })).find((h) => h.sourceId === old)!;
    expect(hit.notes?.[0]).toContain("已过时");
    expect(hit.notes?.[0]).toContain(`src:${current}`);
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "proj", spaces: ["proj"], tools: null, actor: "agent" };
    const read = await callTool(ctx, "read_source", { source: old });
    expect(read.text).toContain("已过时 L4");
    expect(read.text).toContain("仅检索（本人设的）");
    // The same range and kind replaces the earlier note; the owner's note is not replaced by an agent.
    await addSourceNote(app, { sourceId: old, lineStart: 4, lineEnd: 4, kind: "outdated", note: "本人：以 v2 为准", by: "owner" });
    expect((await addSourceNote(app, { sourceId: old, lineStart: 4, lineEnd: 4, kind: "outdated", note: "agent 再标", by: "agent" })).kept).toBe(true);
    expect((await sourceNotes(app, old)).map((n) => n.note)).toEqual(["本人：以 v2 为准"]);
  });

  it("批量定级时，明确给空名单就不选材料，省略名单才按其他条件选", async () => {
    const filter = { space: "proj", title_contains: "退款方案" };
    expect((await selectSources(app, filter)).map(row => row.id).sort()).toEqual([current, old].sort());
    expect((await selectSources(app, { ...filter, ids: [current] })).map(row => row.id)).toEqual([current]);
    expect(await selectSources(app, { ...filter, ids: [] })).toEqual([]);
    expect(await selectSources(app, { ids: [] })).toEqual([]);
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "proj", spaces: ["proj"], tools: null, actor: "agent" };
    const result = await callTool(ctx, "set_source_attention", { ...filter, ids: [], level: "ignore", reason: "已归档" });
    expect(result.text).toContain("没有符合条件的材料");
  });

  it("gives agents tools to set levels in bulk and annotate, within the spaces they may change", async () => {
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "proj", spaces: ["proj"], tools: null, actor: "agent" };
    const set = await callTool(ctx, "set_source_attention", { level: "reference", reason: "历史归档目录", wiki_path_contains: "历史归档" });
    expect(set.text).toMatch(/1 份是本人定的/);
    const note = await callTool(ctx, "annotate_source", { source: current, kind: "key", from: 2, to: 2, note: "退款口径" });
    expect(note.isError).toBeFalsy();
    const outside: ToolContext = { ...ctx, spaces: ["personal"] };
    expect((await callTool(outside, "annotate_source", { source: current, kind: "key", note: "x" })).isError).toBe(true);
  });

  it("rules give new material a level and can be applied to what is stored", async () => {
    await saveAttentionRule(app, { name: "历史归档只检索", level: "reference", conditions: { field: "meta.wikiPath", op: "contains", value: "历史归档" } });
    const later = await doc("lark:doc-v0", "退款方案 v0", "更早的方案", { wikiPath: "项目 A / 历史归档 / 2023" });
    expect(await levelOf(app, later)).toEqual({ level: "reference", by: "rule" });
    await run(app.db, "update sources set attention = null, attention_by = null where id = ?", later);
    expect((await applyAttentionRulesToExisting(app, ["proj"])).changed).toBe(1);
    expect((await levelOf(app, later)).by).toBe("rule");
    expect((await selectSources(app, { space: "proj", level: "reference" })).map((s) => s.id)).toContain(later);
  });
});

describe("digesting stored material in batches", () => {
  it("tells a grading batch what the owner decided by hand, and which docs a link dragged in", async () => {
    const told = await ownerChoices(app, "proj");
    expect(told).toContain("- 忽略：《周报模板》");
    expect(told).toContain("- 仅检索：《退款方案 v1》");
    // An Agent's guess is not an example of what the owner wants.
    expect(told).not.toContain("退款方案 v2");
    expect(await ownerChoices(app, "personal")).toBe("");
    const reader = { userId: "owner", scope: ["proj"] };
    expect(await broughtBy(app, { parentUrl: "lark:doc-v2" }, reader)).toBe("跟着《退款方案 v2》里的链接带进来的");
    expect(await broughtBy(app, { parentUrl: "lark:doc-v2" }, { userId: "owner", scope: ["personal"] })).toBe("跟着别的文档里的链接带进来的");
    expect(await broughtBy(app, { parentUrl: "lark:gone" }, reader)).toBe("跟着别的文档里的链接带进来的");
    expect(await broughtBy(app, {}, reader)).toBe("");
  });

  it("works through the matching sources one batch at a time, focus first, skipping reference and ignore", async () => {
    for (let i = 0; i < 5; i++) await doc(`lark:chat-${i}`, `值班群 ${i}`, `值班记录 ${i}\n`.repeat(40));
    const job = await createDigestJob(app, "owner", { mode: "digest", space: "proj", filter: {}, goal: "整理成值班手册", batch: 1 });
    // focus (v2) + normal ones; v1, v0 (reference) and the template (ignore) are skipped.
    expect(await countDigest(app, job)).toEqual({ total: 6, left: 6 });
    const first = await getRun(app, (await getDigestJob(app, job.id)).runId!);
    expect(first.kind).toBe("digest");
    expect(first.input.sourceIds).toEqual([current]);
    // Nothing new is queued while a batch waits.
    expect(await queueNextBatch(app, job.id)).toEqual([]);
    await setDigestStatus(app, "owner", job.id, "stopped");
    expect((await listDigestJobs(app)).map((j) => j.id)).not.toContain(job.id);
  });

  it("keeps `parallel` batches in flight, each with its own sources", async () => {
    const job = await createDigestJob(app, "owner", { mode: "triage", space: "proj", filter: { title_contains: "值班群" }, batch: 1, parallel: 3 });
    const batches = async () => (await all<{ input: string }>(app.db, "select input from runs where kind = 'triage' and status = 'queued' and json_extract(input, '$.jobId') = ?", job.id)).map((r) => JSON.parse(r.input).sourceIds[0]);
    expect(await batches()).toHaveLength(3);
    expect(new Set(await batches()).size).toBe(3);
    await updateDigestJob(app, "owner", job.id, { parallel: 4 });
    expect(new Set(await batches()).size).toBe(4);
    expect((await getDigestJob(app, job.id)).body.batch).toBe(1);
    await setDigestStatus(app, "owner", job.id, "stopped");
  });

  it("waits for the job it comes after", async () => {
    const first = await createDigestJob(app, "owner", { mode: "triage", space: "proj", filter: { title_contains: "值班群" }, batch: 1 });
    const then = await createDigestJob(app, "owner", { mode: "digest", space: "proj", filter: { title_contains: "值班群" }, after: first.id });
    expect((await getDigestJob(app, then.id)).runId).toBeNull();
    await setDigestStatus(app, "owner", first.id, "stopped");
    expect(await queueNextBatch(app, then.id)).toHaveLength(1);
    await setDigestStatus(app, "owner", then.id, "stopped");
  });

  it("runs a triage batch with an Agent, records what was done and queues the next", async () => {
    app.config.agents.profiles.push({ id: "fake", name: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_SAY: "分好了：都是一般。" }, idleTimeoutMs: 60000 });
    app.config.agents.default = "fake";
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const job = await createDigestJob(app, "owner", { mode: "triage", space: "proj", filter: { title_contains: "值班群" }, batch: 3 });
      expect(job.total).toBe(5);
      const r = await getRun(app, job.runId!);
      await run(app.db, "update runs set status = 'running' where id = ?", r.id);
      const out = await __testHandlers.get("triage")!({ app, run: r, signal: new AbortController().signal, event: (t, d) => dbLater(() => addRunEvent(app, r.id, t, d)), output: (d) => setRunOutput(app, r.id, d) }) as { summary: string };
      await run(app.db, "update runs set status = 'done' where id = ?", r.id);
      expect(out.summary).toContain("分好了");
      const after = await getDigestJob(app, job.id);
      expect((await countDigest(app, after)).left).toBe(2);
      expect(after.runId).not.toBe(r.id);
      expect((await getRun(app, after.runId!)).input.sourceIds).toHaveLength(2);
    } finally {
      await server.close();
    }
  }, 60000);
});
