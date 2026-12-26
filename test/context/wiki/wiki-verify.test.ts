import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { createRun, listRuns, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { agentProfileSchema } from "../../../src/core/config.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace, relateSpaces, updateSpace } from "../../../src/core/spaces.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { pageExists, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { nominate, nextBatch, settleWrites } from "../../../src/context/wiki/distill.ts";
import { getGeneration, pageChecks, reportText, startGeneration } from "../../../src/context/wiki/verify.ts";
import { getRun, ResumeRunAt } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { listQuestions } from "../../../src/context/wiki/questions.ts";
import { auditCandidates, qualityOverview, scheduleAudit } from "../../../src/context/sources/quality/audit.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { RunSetupError } from "../../../src/kernel/runs/run-setup.ts";
import { SandboxStartError } from "../../../src/kernel/agent/sandbox/sandbox.ts";
import { judgeRunSetup } from "../../../src/kernel/base/diagnostics/health.ts";
import { testApp } from "../../helpers.ts";

const app = testApp();
for (const id of ["project", "materials"]) createSpace(app, { id, name: id === "project" ? "项目 A" : "材料", kind: "project" });
relateSpaces(app, "project", "materials", { origin: "owner" });
importText(app, "materials", { uri: "README.md", text: "项目 A 的示例材料" });
const dir = mkdtempSync(join(tmpdir(), "omem-wiki-verify-"));
const checkFile = join(dir, "check");
const writeFile = join(dir, "write");
app.config.agents.default = "fake";
app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "wiki", FAKE_WIKI_CHECK_FILE: checkFile, FAKE_WIKI_WRITE_FILE: writeFile } })];
const server = await startServer(app, { port: 0, quiet: true });
startWorker(app);
afterAll(async () => {
  stopWorker();
  await server.close();
});

const brief = (slug: string, title: string) => ({ slug, title, kind: "guide", question: "怎么开始？", outline: "以示例说明", entry_points: ["materials:README.md"] });
/** A generation of writing runs, as a plan queues them; resolves with its report once settled. */
async function generate(id: string, pages: { slug: string; title: string }[]) {
  const writes = pages.map((p) => ({ ...p, runId: createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "project", title: `写作：${p.title}`, input: { brief: brief(p.slug, p.title), readSpaces: ["project", "materials"] } }).id }));
  startGeneration(app, { id, spaceId: "project", writes });
  const until = Date.now() + 90_000;
  while (Date.now() < until) {
    const g = getGeneration(app, id);
    if (g?.reportedAt) return g;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("generation did not settle");
}
// The generation's record in the web's notifications.
const lastNotice = () => all<{ title: string; body: string; context: string }>(app.db, "select title, body, context from notifications where title like 'Wiki「%' order by at desc limit 1")[0];

it("revises a page the checker found wrong, publishes it once it passes, and reports quietly", async () => {
  writeFileSync(checkFile, "once");
  const g = await generate("g1", [{ slug: "overview", title: "概览" }]);
  expect(readPage(app, "project", "overview").body).toBe("示例正文（已按核对改）[材料](src:README.md#L1-L1)\n");
  const rec = pageChecks(app, "project", "overview")[0];
  expect(rec).toMatchObject({ status: "passed", rounds: 2, fixed: 1, open: [] });
  expect(rec.history[0].findings[0]).toMatchObject({ kind: "negative" });
  expect(g.report).toMatchObject({ written: [{ slug: "overview" }], fixed: 1, conflicts: [], otherOpen: 0, unchecked: [], missing: [] });
  const n = lastNotice();
  expect(n.title).toBe("Wiki「项目 A」写完了 1 页");
  expect(JSON.parse(n.context).urgency).toBe("silent");
  expect(n.body).toContain("写了 1 页：[[project:overview|概览]]。");
  expect(n.body).toContain("核对后改正 1 处");
}, 120000);

it("tells the owner only of a sentence the writer did not fix over two rounds, in plain words with the page as a titled link", async () => {
  writeFileSync(checkFile, "always");
  const g = await generate("g2", [{ slug: "overview", title: "概览" }]);
  const rec = pageChecks(app, "project", "overview")[0];
  expect(rec).toMatchObject({ status: "open", rounds: 3 });
  expect(rec.open).toHaveLength(1);
  expect(g.report!.conflicts).toEqual([{ slug: "overview", title: "概览", text: expect.stringContaining("说没有转写，材料里有转写") }]);
  expect(g.report!.otherOpen).toBe(0);
  const n = lastNotice();
  expect(n.title).toBe("Wiki「项目 A」有 1 页的说法和材料对不上，写作没改掉");
  // Not pushed at once: it goes with the day's other non-urgent things.
  expect(JSON.parse(n.context).urgency).toBe("later");
  expect(n.body).toContain("- [[project:overview|概览]]：说没有转写，材料里有转写");
  expect(n.body).not.toMatch(/submit_page_check|(^|\s)#\/wiki\//);
  expect(`${n.title}${n.body}`).not.toMatch(/要你看|要你定/);
}, 120000);

it("keeps what the checker only found in its last round in the page's record, and pushes nothing", async () => {
  writeFileSync(checkFile, "fresh");
  const g = await generate("g2b", [{ slug: "overview", title: "概览" }]);
  expect(pageChecks(app, "project", "overview")[0]).toMatchObject({ status: "open", rounds: 3 });
  expect(g.report).toMatchObject({ conflicts: [], otherOpen: 1 });
  const n = lastNotice();
  expect(n.title).toBe("Wiki「项目 A」写完了 1 页");
  expect(JSON.parse(n.context).urgency).toBe("silent");
  expect(n.body).toContain("最后一轮核对还提了 1 条意见没来得及改");
}, 120000);

it("asks a checker that ended without a conclusion once more; still nothing, the page is published unchecked and left to the nightly audit", async () => {
  // Told it handed nothing in, the checker does: the page is checked as usual.
  writeFileSync(checkFile, "nothing-once");
  let g = await generate("g2c", [{ slug: "overview", title: "概览" }]);
  expect(pageChecks(app, "project", "overview")[0]).toMatchObject({ status: "passed", rounds: 1 });
  expect(g.report!.unchecked).toEqual([]);
  // Twice nothing: published, marked, and not something for the owner to do.
  writeFileSync(checkFile, "nothing");
  g = await generate("g2d", [{ slug: "overview", title: "概览" }]);
  const rec = pageChecks(app, "project", "overview")[0];
  expect(rec.status).toBe("unchecked");
  expect(rec.notes.join()).not.toContain("submit_page_check");
  expect(g.report).toMatchObject({ written: [{ slug: "overview" }], unchecked: [{ slug: "overview", title: "概览" }], conflicts: [], missing: [] });
  const n = lastNotice();
  expect(n.title).toBe("Wiki「项目 A」写完了 1 页");
  expect(JSON.parse(n.context).urgency).toBe("silent");
  expect(n.body).toContain("1 页这次没有核对完（[[project:overview|概览]]），已经标成“没有核对完”，留给夜间抽检再核。");
  expect(n.body).not.toContain("submit_page_check");
  // The nightly audit takes it first, though a writing run wrote it.
  expect(auditCandidates(app).find((c) => c.slug === "overview")).toMatchObject({ pipeline: "wiki-write", rank: 0, why: "写作时没有核对完" });
}, 180000);

it("核对时没有空位：回队列等，轮到了接着核对，不重写，也不当成没核对就发布", async () => {
  writeFileSync(checkFile, "");
  const original = runner.runRole;
  let looks = 0;
  const turns = vi.spyOn(runner, "runRole").mockImplementation((a, input) => {
    if (input.role !== "wiki-checker" || ++looks > 2) return original(a, input);
    throw new ResumeRunAt(Date.now());
  });
  try {
    const g = await generate("g-full", [{ slug: "overview", title: "概览" }]);
    expect(g.report!.unchecked).toEqual([]);
    expect(pageChecks(app, "project", "overview")[0]).toMatchObject({ status: "passed" });
    expect(turns.mock.calls.map(([, input]) => input.role)).toEqual(["wiki-writer", "wiki-checker", "wiki-checker", "wiki-checker"]);
  } finally { turns.mockRestore(); }
}, 60000);

it("核对缺工具只试一次，写作沙箱起不来时保留失败原因，不再自动重写", async () => {
  const original = runner.runRole;
  const turns = vi.spyOn(runner, "runRole").mockImplementation((a, input) => {
    if (input.role === "wiki-checker") throw new RunSetupError("missing-tools", "缺少核对工具");
    return original(a, input);
  });
  try {
    const checked = await generate("g-setup", [{ slug: "overview", title: "概览" }]);
    expect(checked.report!.unchecked).toHaveLength(1);
    expect(turns.mock.calls.filter(([, input]) => input.role === "wiki-checker")).toHaveLength(1);
    expect(pageChecks(app, "project", "overview")[0].notes.join()).toContain("试了 1 次");
    turns.mockRejectedValue(new SandboxStartError("没有挂载工作目录"));
    const failed = await generate("g-sandbox", [{ slug: "setup", title: "说明" }]);
    expect(failed.pages[0].runs).toHaveLength(1);
    expect(getRun(app, failed.pages[0].runs[0]).output.setupFault).toBe("sandbox");
    expect(reportText(failed, failed.report!)).not.toContain("试了 2 次");
    expect(judgeRunSetup(app).body).toContain("没有挂载工作目录");
  } finally { turns.mockRestore(); }
}, 60000);

it("tries a planned page that was not written once more, then records it as missing without pushing", async () => {
  writeFileSync(checkFile, "pass");
  // The fake writer always writes `overview`: the page `faq` never gets its draft.
  const g = await generate("g3", [{ slug: "overview", title: "概览" }, { slug: "faq", title: "常见问题" }]);
  expect(pageExists(app, "project", "faq")).toBe(false);
  expect(g.pages.find((p) => p.slug === "faq")!.runs).toHaveLength(2);
  expect(listRuns(app, { kind: "wiki-write", limit: 50 }).filter((r) => r.title.startsWith("重写：常见问题"))).toHaveLength(1);
  expect(g.report!.missing).toEqual([{ slug: "faq", title: "常见问题", reason: expect.stringContaining("没有提交页面") }]);
  expect(g.report!.written.map((p) => p.slug)).toEqual(["overview"]);
  expect(reportText(g, g.report!)).toContain("1 页试了 2 次没写成：「常见问题」");
  expect(lastNotice().title).toBe("Wiki「项目 A」写完了 1 页");
  expect(JSON.parse(lastNotice().context).urgency).toBe("silent");
  // A passed check since: the page is no longer the audit's.
  expect(auditCandidates(app).find((c) => c.slug === "overview")).toBeUndefined();
}, 120000);

it("saves at once and records it when the space turned checking off", async () => {
  updateSpace(app, "project", { settings: { wikiVerify: false } });
  writeFileSync(checkFile, "always");
  await generate("g4", [{ slug: "overview", title: "概览" }]);
  expect(readPage(app, "project", "overview").body).toBe("示例正文[材料](src:README.md#L1-L1)\n");
  expect(pageChecks(app, "project", "overview")[0]).toMatchObject({ status: "off", rounds: 0 });
  updateSpace(app, "project", { settings: { wikiVerify: true } });
}, 120000);

it("材料不足时记下缺口，等所引材料有变化再规划", async () => {
  writeFileSync(writeFile, "insufficient");
  const source = importText(app, "project", { uri: "limits.md", text: "退款上限由业务线规定。" });
  const { id } = nominate(app, { userId: "owner", origin: "sweep", space: "project", kind: "knowledge", conclusion: "项目 A 的退款上限", refs: [`src:${source.id}#L1-L1`] });
  const title = "退款上限", slug = "limits";
  const writer = createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "project", title,
    input: { brief: brief(slug, title), distillEvidence: true, distill: [id], readSpaces: ["project", "materials"] } });
  run(app.db, "update distill_nominations set write_run = ? where id = ?", writer.id, id);
  const g = startGeneration(app, { spaceId: "project", writes: [{ slug, title, runId: writer.id }] });
  const finished = await waitForRun(app, writer.id);
  writeFileSync(writeFile, "write");
  const note = "材料缺少退款上限的正式规定。";
  expect(finished.status, finished.error ?? "").toBe("done");
  expect(finished.output).toMatchObject({ published: false, stayQuiet: note, summary: note });
  expect(finished.output.stageResults).not.toHaveProperty("wiki/submit");
  expect(pageExists(app, "project", slug)).toBe(false);
  const row = () => one(app.db, "select status, note, written_at, write_run from distill_nominations where id = ?", id);
  await vi.waitFor(() => {
    expect(row()).toEqual({ status: "insufficient", note, written_at: null, write_run: writer.id });
    expect(getGeneration(app, g.id)?.report).toMatchObject({ written: [], missing: [], notes: expect.arrayContaining([expect.stringContaining(note)]) });
  });
  expect(getGeneration(app, g.id)?.pages[0].runs).toEqual([writer.id]);
  const list = await server.inject("/api/distill/nominations?status=insufficient");
  expect(list.json().nominations).toMatchObject([{ id, note }]);
  importText(app, "project", { uri: "other.md", text: "差旅报销制度" });
  settleWrites(app);
  const later = Date.now() + 3 * 86400_000;
  expect(nextBatch(app, later)).toBeNull();
  importText(app, "project", { uri: "limits.md", text: "项目 A 的退款上限是三千元。" });
  settleWrites(app);
  expect(row()).toMatchObject({ status: "pending", write_run: null, written_at: null });
  expect(nextBatch(app, later)).toMatchObject({ group: "page", ids: [id] });
}, 60000);

it("核对后发现材料不足，保留旧页并结束本次写作", async () => {
  writeFileSync(checkFile, "once");
  writeFileSync(writeFile, "insufficient-after-check");
  writePage(app, "project", "overview", { meta: { title: "概览", kind: "guide" }, body: "原来的退款规则。" }, { commit: false });
  const before = readPage(app, "project", "overview");
  const g = await generate("insufficient-revision", [{ slug: "overview", title: "概览" }]);
  writeFileSync(writeFile, "write");
  expect(g.pages[0].runs).toHaveLength(1);
  expect(getRun(app, g.pages[0].runs[0]).output).toMatchObject({ published: false, wikiWriterStage: "wiki/revise/1" });
  expect(g.report).toMatchObject({ written: [], missing: [] });
  expect(readPage(app, "project", "overview")).toEqual(before);
}, 90000);

it("sends a page over the length limit back to be split, whatever the checker says", async () => {
  writeFileSync(checkFile, "pass");
  writeFileSync(writeFile, "long");
  await generate("g5", [{ slug: "overview", title: "概览" }]);
  writeFileSync(writeFile, "write");
  const rec = pageChecks(app, "project", "overview")[0];
  // The checker passed it; the host's own length finding sent it back once, and the shorter version passed.
  expect(rec.history[0].findings).toEqual([expect.objectContaining({ kind: "length", basis: expect.stringContaining("宿主") })]);
  expect(rec).toMatchObject({ status: "passed", rounds: 2, fixed: 1 });
  expect(readPage(app, "project", "overview").body).toBe("示例正文（已按核对改）[材料](src:README.md#L1-L1)\n");
}, 120000);

it("takes what nobody is sure of out of the page and asks nobody; an answer handed in later is written into the page", async () => {
  writeFileSync(checkFile, "unsure");
  writeFileSync(writeFile, "questions");
  const g = await generate("g6", [{ slug: "overview", title: "概览" }]);
  writeFileSync(writeFile, "write");
  writeFileSync(checkFile, "pass");
  const rec = pageChecks(app, "project", "overview")[0];
  expect([...(rec.questions ?? [])].sort()).toEqual(["A 业务的退款上限是多少？", "退款是原路退回还是退到余额？"].sort());
  // Both became the page's open questions, outside the page; an agent looked and settled one itself, the other waits on the page.
  expect(readPage(app, "project", "overview").body).not.toMatch(/待确认|还没查清/);
  const qs = listQuestions(app, { spaceId: "project", page: "overview", status: ["open", "needs-owner", "answered", "resolved"] });
  // Both are written in the same millisecond, so which one the investigation reads first (and settles) can be either.
  expect(qs.map((q) => [q.question, q.source]).sort()).toEqual([
    ["A 业务的退款上限是多少？", "checker"],
    ["退款是原路退回还是退到余额？", "writer"],
  ]);
  expect(qs.map((q) => q.status).sort()).toEqual(["needs-owner", "resolved"]);
  expect(g.resolveRunId).toBeTruthy();
  expect(g.report).toMatchObject({ resolvedByAgent: 1, questionsLeft: 1 });
  const n = lastNotice();
  expect(n.title).toBe("Wiki「项目 A」写完了 1 页");
  expect(JSON.parse(n.context).urgency).toBe("silent");
  expect(n.body).toContain("1 个问题已经查清");
  expect(n.body).toContain("有 1 个点没查清，没有写进页面，留在[未决问题清单](#/wiki/project?questions=1)里");
  // No form, no card: nothing waits for the owner.
  expect(all(app.db, "select id from asks where json_extract(context, '$.handler') = 'wiki-questions'")).toEqual([]);
  // Later someone who uses the page gets the answer (in a conversation, or from new material) and hands it in.
  const left = qs.find((q) => q.status === "needs-owner")!;
  const settled = qs.find((q) => q.status === "resolved")!;
  const agent = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "project", spaces: null, tools: null, actor: "agent" }))!;
  const read = (await callTool(agent, "read_page", { page: "overview" })).text;
  expect(read).toContain("这页还有 1 个没查清的点");
  expect(read).toContain(`- ${left.id}：${left.question}（查过，材料里没有答案）`);
  const before = listRuns(app, { kind: "wiki-write", limit: 100 }).length;
  const handed = await callTool(agent, "answer_wiki_question", { id: left.id, answer: "3000 元", from: "小王在项目 A 群里回复" });
  expect(handed.isError).toBe(false);
  const after = listRuns(app, { kind: "wiki-write", limit: 100 });
  expect(after.length).toBe(before + 1);
  const instructions = String((getRun(app, after[0].id).input as { instructions?: string }).instructions);
  expect(instructions).toContain("小王在项目 A 群里回复");
  expect(instructions).toContain("答：3000 元");
  expect(instructions).not.toContain(settled.question);
  // Handed in once: a second time changes nothing.
  expect((await callTool(agent, "answer_wiki_question", { id: left.id, answer: "5000 元", from: "本人在对话里说" })).text).toContain("不用再交");
  // The page written with the answer closes the question, and the page no longer lists it.
  const until = Date.now() + 60_000;
  while (getRun(app, after[0].id).status !== "done" && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  const done = listQuestions(app, { spaceId: "project", page: "overview", status: ["resolved"] });
  expect(done.map((q) => q.question).sort()).toEqual(["A 业务的退款上限是多少？", "退款是原路退回还是退到余额？"].sort());
  expect(done.find((q) => q.id === left.id)).toMatchObject({ answer: "3000 元", note: "答案来自：小王在项目 A 群里回复；已写进页面" });
  expect((await callTool(agent, "read_page", { page: "overview" })).text).not.toContain("没查清的点");
}, 120000);

it("audits a page published with an open finding after three rounds and records the new verdict under wiki-write", async () => {
  writeFileSync(checkFile, "always");
  await generate("g-audit", [{ slug: "overview", title: "概览" }]);
  const rec = pageChecks(app, "project", "overview")[0];
  expect(rec).toMatchObject({ status: "open", rounds: 3 });
  writeFileSync(checkFile, "pass");
  const task = scheduleAudit(app)!;
  const done = await waitForRun(app, task.id);
  expect(done.output).toMatchObject({ audited: 1, ok: 1 });
  expect(done.output.summary).toContain("wiki-write 100%（1 页）");
  const overview = qualityOverview(app);
  expect(overview.recent.find(r => r.auditRun === task.id)).toMatchObject({
    category: "page", pipeline: "wiki-write", writerRun: rec.runId, target: "overview", why: "核对后仍有 1 条意见照发", verdict: "ok",
  });
  expect(overview.waiting).toBe(0);
}, 180000);
