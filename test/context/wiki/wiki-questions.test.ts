import { describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { createRun, getRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { addQuestions, getQuestion, listQuestions, questionCounts, READER_LIMIT } from "../../../src/context/wiki/questions.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { getGeneration, recheckPages, recordCheck, settleWikiRun, startGeneration } from "../../../src/context/wiki/verify.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
await createSpace(app, { id: "biz", name: "业务 A", kind: "project" });
const src = (await upsertSource(app, { spaceId: "biz", kind: "doc", uri: "docs/退款.md", title: "退款", text: "一\n二\n三\n四" })).id;
const write = (slug: string, body: string) => writePage(app, "biz", slug, { meta: { title: slug, kind: "guide" }, body }, { commit: true });
const agent = async (runId: string | null) => (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "biz", spaces: null, tools: null, actor: "agent" })))!;

describe("open questions", () => {
  it("are recorded by write_page outside the page, and an agent can settle them", async () => {
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "biz", title: "写一页" });
    await run(app.db, "update runs set status = 'done' where id = ?", r.id);
    const first = await write("guides/limit", "退款按业务类型区分。");
    const w = await callTool(await agent(r.id), "write_page", { base: first.revision, page: "guides/limit", title: "退款上限", summary: "s", body: "上限按业务定。", questions: [{ question: "A 业务的上限是多少？", why: "两份材料不同", refs: [`src:${src}#L2-L2`] }, "B 业务呢？"] });
    expect(w.text).toContain("2 个未决问题");
    expect((await readPage(app, "biz", "guides/limit")).body).not.toContain("上限是多少");
    // 同一毫秒写入的问题按编号排序，前后次序不代表写入顺序。
    const questions = await listQuestions(app, { spaceId: "biz", page: "guides/limit" });
    const a = questions.find(q => q.question === "A 业务的上限是多少？")!;
    expect(a).toMatchObject({ question: "A 业务的上限是多少？", why: "两份材料不同", source: "writer", status: "open", refs: [`src:${src}#L2-L2`] });
    expect((await questionCounts(app, "biz"))["guides/limit"]).toBe(2);
    expect((await callTool(await agent(null), "settle_wiki_question", { id: a.id, outcome: "needs-owner", importance: 3, note: "两份制度都没写，要问结算的负责人" })).isError).toBe(false);
    expect((await listQuestions(app, { spaceId: "biz", page: "guides/limit", status: ["needs-owner"] }))[0]).toMatchObject({ importance: 3, note: "两份制度都没写，要问结算的负责人" });
  });

  it("are listed under the page for an agent that reads it: with ids and how to hand an answer in when it can, the questions alone when it cannot write", async () => {
    const [a, b] = await listQuestions(app, { spaceId: "biz", page: "guides/limit" });
    expect([a.importance, b.importance]).toEqual([3, 2]);
    const full = (await callTool(await agent(null), "read_page", { page: "guides/limit" })).text;
    expect(full).toContain("这页还有 2 个没查清的点，没有写进正文");
    expect(full).toContain(`- ${a.id}：A 业务的上限是多少？（查过，材料里没有答案）`);
    expect(full).toContain(`- ${b.id}：B 业务呢？`);
    expect(full).toContain("回答里明说这一点还没确认");
    expect(full).toContain("answer_wiki_question(id, answer, from)");
    // A run that only reads (a guest's): told the point is open, given nothing to write with.
    const reader = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "biz", spaces: ["biz"], tools: new Set(["search", "read_page"]), actor: "agent" })))!;
    const plain = (await callTool(reader, "read_page", { page: "guides/limit" })).text;
    expect(plain).toContain("- A 业务的上限是多少？（查过，材料里没有答案）");
    expect(plain).toContain("回答里明说这一点还没确认，不要猜");
    expect(plain).not.toMatch(/wq[a-z0-9]+|answer_wiki_question|settle_wiki_question/);
    expect((await callTool(reader, "answer_wiki_question", { id: a.id, answer: "3000 元", from: "对方说的" })).isError).toBe(true);
    expect((await getQuestion(app, a.id))!.status).toBe("needs-owner");
    // A role that rewrites pages itself (it has write_page and settle_wiki_question) is told to write the answer in and close it.
    const writer = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "biz", spaces: ["biz"], tools: new Set(["read_page", "write_page", "settle_wiki_question"]), actor: "agent" })))!;
    expect((await callTool(writer, "read_page", { page: "guides/limit" })).text).toContain("settle_wiki_question(id, outcome=resolved, note)");
    // Only the first few of a long list; a page without questions gets no note.
    await write("guides/long", "一页。");
    await addQuestions(app, "biz", "guides/long", Array.from({ length: READER_LIMIT + 3 }, (_, i) => ({ question: `第 ${i + 1} 个问题` })), { source: "writer" });
    expect((await callTool(await agent(null), "read_page", { page: "guides/long" })).text).toContain("…另有 3 个");
    await write("cases/c", "没有未决问题。");
    expect((await callTool(await agent(null), "read_page", { page: "cases/c" })).text).not.toContain("没查清的点");
  });

  it("stay on their page when a generation ends: no form, no card, a quiet record that says where they are", async () => {
    await write("guides/many", "很多问题的一页。");
    const w = await createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "biz", title: "写作：多", input: { brief: { slug: "guides/many", title: "多", kind: "guide", question: "?", outline: "", entry_points: [] } } });
    await run(app.db, "update runs set status = 'done' where id = ?", w.id);
    const ids = await addQuestions(app, "biz", "guides/many", Array.from({ length: 8 }, (_, i) => ({ question: `问题 ${i + 1}` })), { source: "writer", runId: w.id });
    for (const [i, id] of ids.entries()) await run(app.db, "update wiki_questions set status = 'needs-owner', importance = ? where id = ?", i === 7 ? 3 : 2, id);
    await startGeneration(app, { id: "gq", spaceId: "biz", writes: [{ slug: "guides/many", title: "多", runId: w.id }] });
    const report = (await settleWikiRun(app, await getRun(app, w.id)))!;
    expect(report.questionsLeft).toBe(8);
    expect((await getGeneration(app, "gq"))!.report).toMatchObject({ questionsLeft: 8, conflicts: [] });
    expect(await listQuestions(app, { spaceId: "biz", page: "guides/many", status: ["needs-owner"] })).toHaveLength(8);
    expect(await all(app.db, "select id from asks where json_extract(context, '$.handler') = 'wiki-questions'")).toEqual([]);
    const n = (await one<{ title: string; body: string; context: string }>(app.db, "select title, body, context from notifications order by at desc limit 1"))!;
    expect(n.title).toBe("Wiki「业务 A」写完了 1 页");
    expect(JSON.parse(n.context).urgency).toBe("silent");
    expect(n.body).toContain("有 8 个点没查清，没有写进页面，留在[未决问题清单](#/wiki/biz?questions=1)里");
    expect(`${n.title}${n.body}`).not.toMatch(/要你看|要你定/);
  });

  it("are shown to those who may write the Wiki, not in what readers get", async () => {
    const { startServer } = await import("../../../src/app/http/server.ts");
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const pageRes = (await server.inject({ method: "GET", url: "/api/wiki/biz/page/guides/limit" })).json();
      expect(pageRes.body).not.toContain("上限是多少");
      expect(pageRes.questions.length).toBe(2);
      const list = (await server.inject({ method: "GET", url: "/api/wiki/biz/questions" })).json();
      expect(list.counts["guides/limit"]).toBe(2);
      expect(list.questions.some((q: { pageTitle: string }) => q.pageTitle === "退款上限")).toBe(true);
      const ids = await addQuestions(app, "biz", "guides/limit", Array.from({ length: 503 }, (_, i) =>
        ({ question: `批次 ${i} 的退款时间按哪个渠道核对？` })), { source: "writer" });
      await run(app.db, "update wiki_questions set created_at=? where space_id=? and question like ?", "2026-12-01", "biz", "批次 %");
      const read = async (args: string) => (await server.inject({ url: "/api/wiki/biz/questions?" + args })).json();
      const count = await read("limit=0");
      expect(count.questions).toEqual([]);
      expect(count.total).toBe(list.questions.length + ids.length);
      expect(count.pending.open).toBe(list.pending.open + ids.length);
      const query = "q=" + encodeURIComponent("按哪个渠道");
      const first = await read(query + "&limit=500");
      const last = await read(query + "&offset=500&limit=50");
      expect(first.total).toBe(503);
      expect(last.total).toBe(503);
      expect(last.questions).toHaveLength(3);
      expect([...first.questions, ...last.questions].map(x => x.id)).toEqual([...ids].sort());
      expect((await read("q=" + encodeURIComponent("退款上限") + "&limit=1")).total).toBe(count.counts["guides/limit"]);
      expect((await read("q=GUIDES%2FLIMIT&limit=1")).total).toBe(count.counts["guides/limit"]);
      expect((await read("q=%25")).total).toBe(0);
      expect((await server.inject({ url: "/api/wiki/biz/questions?limit=501" })).statusCode).toBe(400);
      expect((await server.inject({ url: "/api/wiki/biz/questions?offset=-1" })).statusCode).toBe(400);
    } finally {
      await server.close();
    }
  });
});

it("filters lapsed questions, exposes page reads and reopens only a lapsed question in the requested space", async () => {
  const id = (await addQuestions(app, "biz", "idle-page", [{ question: "原口径还需要追吗？" }], { source: "writer" }))[0];
  await run(app.db, "update wiki_questions set status = 'lapsed', note = '这页 45 天没有被读到，问题不再追' where id = ?", id);
  await run(app.db, "insert into page_reads(space_id,slug,day,n) values('biz','idle-page',?,3)", new Date().toISOString().slice(0, 10));
  const server = await (await import("../../../src/app/http/server.ts")).startServer(app, { port: 0, quiet: true });
  try {
    const list = (await server.inject({ method: "GET", url: "/api/wiki/biz/questions" })).json();
    expect(list.questions.some((q: { id: string }) => q.id === id)).toBe(false);
    expect(list.lapsed).toBe(1);
    expect(list.counts["idle-page"]).toBeUndefined();
    const old = (await server.inject({ method: "GET", url: "/api/wiki/biz/questions?status=lapsed" })).json();
    expect(old.questions).toHaveLength(1);
    expect(old.questions[0]).toMatchObject({ id, reads30: 3 });
    expect((await server.inject({ method: "POST", url: `/api/wiki/personal/questions/${id}/reopen`, payload: {} })).statusCode).toBe(404);
    const opened = await server.inject({ method: "POST", url: `/api/wiki/biz/questions/${id}/reopen`, payload: {} });
    expect(opened.json().status).toBe("open");
    expect((await server.inject({ method: "POST", url: `/api/wiki/biz/questions/${id}/reopen`, payload: {} })).statusCode).toBe(404);
  } finally {
    await server.close();
  }
});

describe("rechecking existing pages", () => {
  it("puts pages never checked through writing and checking, a bounded batch at a time, oldest first", async () => {
    const before = (await listRuns(app, { kind: "wiki-write", limit: 500 })).length;
    await write("cases/a", "已经核对。");
    await recordCheck(app, "biz", "cases/a", { runId: "r_x", at: new Date().toISOString(), status: "passed", rounds: 1, fixed: 0, rejected: 0, restored: 0, open: [], notes: [], history: [] });
    const r = await recheckPages(app, "biz", { userId: "owner", limit: 2 });
    expect(r.pages).toHaveLength(2);
    expect(r.pages).not.toContain("cases/a");
    expect(r.remaining).toBeGreaterThan(0);
    const runs = await listRuns(app, { kind: "wiki-write", limit: 500 });
    expect(runs.length).toBe(before + 2);
    expect(String((runs[0].input as { instructions?: string }).instructions)).toContain("重新核对这一页");
    for (const x of runs.slice(0, 2)) await run(app.db, "update runs set status = 'cancelled' where id = ?", x.id);
    // At most RECHECK_MAX however much is asked.
    expect((await recheckPages(app, "biz", { userId: "owner", limit: 999 })).pages.length).toBeLessThanOrEqual(50);
    for (const x of await all<{ id: string }>(app.db, "select id from runs where kind = 'wiki-write' and status = 'queued'")) await run(app.db, "update runs set status = 'cancelled' where id = ?", x.id);
  });
});
