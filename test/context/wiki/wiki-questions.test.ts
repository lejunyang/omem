import { describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { createRun, getRun, listRuns } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { git } from "../../../src/core/git.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { HEADING, migratePage, migrateState, migrateUnresolved, queueMigration, splitUnresolved } from "../../../src/context/wiki/migrate.ts";
import { addQuestions, getQuestion, listQuestions, questionCounts, READER_LIMIT, retireQuestionAsks } from "../../../src/context/wiki/questions.ts";
import { createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { pageContext, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { getGeneration, recheckPages, recordCheck, settleWikiRun, startGeneration } from "../../../src/context/wiki/verify.ts";
import { testApp } from "../../helpers.ts";

const app = testApp();
createSpace(app, { id: "biz", name: "业务 A", kind: "project" });
const src = upsertSource(app, { spaceId: "biz", kind: "doc", uri: "docs/退款.md", title: "退款", text: "一\n二\n三\n四" }).id;
const write = (slug: string, body: string) => writePage(app, "biz", slug, { meta: { title: slug, kind: "guide" }, body }, { commit: true });
const agent = (runId: string | null) => toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "biz", spaces: null, tools: null, actor: "agent" }))!;

describe("the old template's unsettled section", () => {
  const page = `退款三天到账。[依据](src:${src}#L1-L2)

## 怎么查

先查售后单。[依据](src:${src}#L3-L3)

## 还没查清

- 两例重试后自行恢复，原因不明。[聊天](src:${src}#L4-L4)
- 上限是 3000 还是 5000 元
  （两份材料说法不同）

另外一段：夜间提交是否次日处理。
`;

  it("is found by its heading alone, split into items, and cut out up to the next heading of its level", () => {
    expect(HEADING.test("## 还没查清")).toBe(true);
    expect(HEADING.test("### 待确认：")).toBe(true);
    expect(HEADING.test("## 还没查清的原因分析")).toBe(false);
    const s = splitUnresolved(page + "\n## 交给谁\n\n交易值班。\n")!;
    expect(s.heading).toBe("还没查清");
    expect(s.items).toEqual([`两例重试后自行恢复，原因不明。[聊天](src:${src}#L4-L4)`, "上限是 3000 还是 5000 元 （两份材料说法不同）", "另外一段：夜间提交是否次日处理。"]);
    expect(s.body).toContain("## 怎么查");
    expect(s.body).toContain("## 交给谁\n\n交易值班。");
    expect(s.body).not.toContain("还没查清");
    // Inside a code block it is text, not a heading; a page without it is left alone.
    expect(splitUnresolved("```\n## 还没查清\n- x\n```\n")).toBeNull();
    expect(splitUnresolved("## 怎么查\n\n先查。")).toBeNull();
  });

  it("moves to the page's open questions with its citations; the rest of the page, its citation state and history stay", () => {
    write("flows/refund", page);
    // An original changed after writing: the page says so before and after the move.
    upsertSource(app, { spaceId: "biz", kind: "doc", uri: "docs/退款.md", title: "退款", text: "一\n二\n三改了\n四" });
    expect(pageContext(app, "biz", "flows/refund").sources[0].stale).toBe(true);
    const r = migratePage(app, "biz", "flows/refund")!;
    expect(r.questions).toBe(3);
    const body = readPage(app, "biz", "flows/refund").body;
    expect(body).not.toContain("还没查清");
    expect(body).toContain(`先查售后单。[依据](src:${src}#L3-L3)`);
    expect(pageContext(app, "biz", "flows/refund").sources[0].stale).toBe(true);
    const qs = listQuestions(app, { spaceId: "biz", page: "flows/refund" });
    expect(qs).toHaveLength(3);
    expect(qs.every((q) => q.source === "migration" && q.status === "open")).toBe(true);
    expect(qs.find((q) => q.question.startsWith("两例"))!.refs).toEqual([`src:${src}#L4-L4`]);
    // The old version is one commit back in the library's history.
    const log = git(app.libraryDir, ["log", "--format=%s", "-2", "--", "biz/wiki/flows/refund.md"]).stdout;
    expect(log).toContain("open questions");
    // Again: nothing left to move, nothing added twice.
    expect(migratePage(app, "biz", "flows/refund")).toBeNull();
    expect(listQuestions(app, { spaceId: "biz", page: "flows/refund" })).toHaveLength(3);
  });

  it("goes through every page in batches, picks up where it stopped, and is queued once", () => {
    write("cases/a", "结论。\n\n## 待确认\n\n- 甲\n");
    write("cases/b", "结论。\n\n### 还没查清\n\n- 乙\n- 丙\n");
    write("cases/c", "没有这一节。\n");
    run(app.db, "delete from kv where key = 'wiki-migrate-unresolved'");
    const first = migrateUnresolved(app, { limit: 2 });
    expect(first.done).toBe(false);
    const rest = migrateUnresolved(app, { limit: 50 });
    expect(rest.done).toBe(true);
    expect(migrateState(app)).toMatchObject({ pages: 2, questions: 3, done: true });
    expect(readPage(app, "biz", "cases/b").body).toBe("结论。\n");
    // Done: not queued again at the next start.
    expect(queueMigration(app)).toBeNull();
    run(app.db, "delete from kv where key = 'wiki-migrate-unresolved'");
    app.config.members.ownerSeesPersonal = false;
    try {
      expect(queueMigration(app)).toBeNull();
      expect(migrateState(app)).toBeNull();
    } finally { app.config.members.ownerSeesPersonal = true; }
    const queued = queueMigration(app)!;
    expect(queued.kind).toBe("wiki-migrate");
    expect(queueMigration(app)).toBeNull();
    run(app.db, "update runs set status = 'cancelled' where id = ?", queued.id);
  });
});

it("never treats pages written after a private installation as legacy pages", () => {
  const fresh = testApp();
  try {
    fresh.config.members.ownerSeesPersonal = false;
    expect(queueMigration(fresh)).toBeNull();
    expect(migrateState(fresh)).toMatchObject({ done: true, looked: 0 });
    writePage(fresh, "personal", "plan", { meta: { title: "计划" }, body: "## 待确认\n\n下周安排" });
    fresh.config.members.ownerSeesPersonal = true;
    expect(queueMigration(fresh)).toBeNull();
    expect(readPage(fresh, "personal", "plan").body).toContain("待确认");
  } finally { fresh.db.close(); }
});

describe("open questions", () => {
  it("are recorded by write_page outside the page, and an agent can settle them", async () => {
    const r = createRun(app, { userId: "owner", kind: "ask", spaceId: "biz", title: "写一页" });
    run(app.db, "update runs set status = 'done' where id = ?", r.id);
    write("guides/limit", "退款按业务类型区分。");
    const w = await callTool(agent(r.id), "write_page", { page: "guides/limit", title: "退款上限", summary: "s", body: "上限按业务定。", questions: [{ question: "A 业务的上限是多少？", why: "两份材料不同", refs: [`src:${src}#L2-L2`] }, "B 业务呢？"] });
    expect(w.text).toContain("2 个未决问题");
    expect(readPage(app, "biz", "guides/limit").body).not.toContain("上限是多少");
    const [a] = listQuestions(app, { spaceId: "biz", page: "guides/limit" });
    expect(a).toMatchObject({ question: "A 业务的上限是多少？", why: "两份材料不同", source: "writer", status: "open", refs: [`src:${src}#L2-L2`] });
    expect(questionCounts(app, "biz")["guides/limit"]).toBe(2);
    expect((await callTool(agent(null), "settle_wiki_question", { id: a.id, outcome: "needs-owner", importance: 3, note: "两份制度都没写，要问结算的负责人" })).isError).toBe(false);
    expect(listQuestions(app, { spaceId: "biz", page: "guides/limit", status: ["needs-owner"] })[0]).toMatchObject({ importance: 3, note: "两份制度都没写，要问结算的负责人" });
  });

  it("are listed under the page for an agent that reads it: with ids and how to hand an answer in when it can, the questions alone when it cannot write", async () => {
    const [a, b] = listQuestions(app, { spaceId: "biz", page: "guides/limit" });
    const full = (await callTool(agent(null), "read_page", { page: "guides/limit" })).text;
    expect(full).toContain("这页还有 2 个没查清的点，没有写进正文");
    expect(full).toContain(`- ${a.id}：A 业务的上限是多少？（查过，材料里没有答案）`);
    expect(full).toContain(`- ${b.id}：B 业务呢？`);
    expect(full).toContain("回答里明说这一点还没确认");
    expect(full).toContain("answer_wiki_question(id, answer, from)");
    // A run that only reads (a guest's): told the point is open, given nothing to write with.
    const reader = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "biz", spaces: ["biz"], tools: new Set(["search", "read_page"]), actor: "agent" }))!;
    const plain = (await callTool(reader, "read_page", { page: "guides/limit" })).text;
    expect(plain).toContain("- A 业务的上限是多少？（查过，材料里没有答案）");
    expect(plain).toContain("回答里明说这一点还没确认，不要猜");
    expect(plain).not.toMatch(/wq[a-z0-9]+|answer_wiki_question|settle_wiki_question/);
    expect((await callTool(reader, "answer_wiki_question", { id: a.id, answer: "3000 元", from: "对方说的" })).isError).toBe(true);
    expect(getQuestion(app, a.id)!.status).toBe("needs-owner");
    // A role that rewrites pages itself (it has write_page and settle_wiki_question) is told to write the answer in and close it.
    const writer = toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "biz", spaces: ["biz"], tools: new Set(["read_page", "write_page", "settle_wiki_question"]), actor: "agent" }))!;
    expect((await callTool(writer, "read_page", { page: "guides/limit" })).text).toContain("settle_wiki_question(id, outcome=resolved, note)");
    // Only the first few of a long list; a page without questions gets no note.
    write("guides/long", "一页。");
    addQuestions(app, "biz", "guides/long", Array.from({ length: READER_LIMIT + 3 }, (_, i) => ({ question: `第 ${i + 1} 个问题` })), { source: "writer" });
    expect((await callTool(agent(null), "read_page", { page: "guides/long" })).text).toContain("…另有 3 个");
    expect((await callTool(agent(null), "read_page", { page: "cases/c" })).text).not.toContain("没查清的点");
  });

  it("stay on their page when a generation ends: no form, no card, a quiet record that says where they are", () => {
    write("guides/many", "很多问题的一页。");
    const w = createRun(app, { userId: "owner", kind: "wiki-write", spaceId: "biz", title: "写作：多", input: { brief: { slug: "guides/many", title: "多", kind: "guide", question: "?", outline: "", entry_points: [] } } });
    run(app.db, "update runs set status = 'done' where id = ?", w.id);
    const ids = addQuestions(app, "biz", "guides/many", Array.from({ length: 8 }, (_, i) => ({ question: `问题 ${i + 1}` })), { source: "writer", runId: w.id });
    for (const [i, id] of ids.entries()) run(app.db, "update wiki_questions set status = 'needs-owner', importance = ? where id = ?", i === 7 ? 3 : 2, id);
    startGeneration(app, { id: "gq", spaceId: "biz", writes: [{ slug: "guides/many", title: "多", runId: w.id }] });
    const report = settleWikiRun(app, getRun(app, w.id))!;
    expect(report.questionsLeft).toBe(8);
    expect(getGeneration(app, "gq")!.report).toMatchObject({ questionsLeft: 8, conflicts: [] });
    expect(listQuestions(app, { spaceId: "biz", page: "guides/many", status: ["needs-owner"] })).toHaveLength(8);
    expect(all(app.db, "select id from asks where json_extract(context, '$.handler') = 'wiki-questions'")).toEqual([]);
    const n = one<{ title: string; body: string; context: string }>(app.db, "select title, body, context from notifications order by at desc limit 1")!;
    expect(n.title).toBe("Wiki「业务 A」写完了 1 页");
    expect(JSON.parse(n.context).urgency).toBe("silent");
    expect(n.body).toContain("有 8 个点没查清，没有写进页面，留在[未决问题清单](#/wiki/biz?questions=1)里");
    expect(`${n.title}${n.body}`).not.toMatch(/要你看|要你定/);
  });

  it("no longer wait in forms sent to the owner: the ones still open are closed at start and their questions go back to their pages", () => {
    const [kept, asked] = addQuestions(app, "biz", "guides/many", [{ question: "卡片上问过、表里还在的问题" }, { question: "另一张卡片问过的问题" }], { source: "writer" });
    const items = [{ field: "q1", id: kept, slug: "guides/many", title: "多", question: "卡片上问过、表里还在的问题" }, { field: "q2", id: "wq_gone_from_table", slug: "guides/many", title: "多", question: "表里已经没有的问题" }];
    const ask = createAsk(app, { runId: null, conversationId: null, userId: "owner", kind: "question", question: "Wiki「业务 A」写作时查不清的 2 个问题", allowText: false, context: { handler: "wiki-questions", spaceId: "biz", items } });
    run(app.db, "update wiki_questions set status = 'asked', ask_id = ? where id = ?", ask.id, kept);
    // Its form was closed some other way earlier; the question was left as asked.
    run(app.db, "update wiki_questions set status = 'asked', ask_id = 'ask_gone' where id = ?", asked);
    expect(retireQuestionAsks(app)).toEqual({ asks: 1, questions: 2, restored: 1 });
    expect(getAsk(app, ask.id).status).toBe("cancelled");
    expect(getQuestion(app, kept)).toMatchObject({ status: "needs-owner", askId: null });
    expect(getQuestion(app, asked)).toMatchObject({ status: "needs-owner", askId: null });
    expect(getQuestion(app, "wq_gone_from_table")).toMatchObject({ spaceId: "biz", page: "guides/many", question: "表里已经没有的问题", status: "needs-owner" });
    // Again at the next start: nothing left to do.
    expect(retireQuestionAsks(app)).toEqual({ asks: 0, questions: 0, restored: 0 });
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
    } finally {
      await server.close();
    }
  });
});

it("filters lapsed questions, exposes page reads and reopens only a lapsed question in the requested space", async () => {
  const id = addQuestions(app, "biz", "idle-page", [{ question: "原口径还需要追吗？" }], { source: "writer" })[0];
  run(app.db, "update wiki_questions set status = 'lapsed', note = '这页 45 天没有被读到，问题不再追' where id = ?", id);
  run(app.db, "insert into page_reads(space_id,slug,day,n) values('biz','idle-page',?,3)", new Date().toISOString().slice(0, 10));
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
    const before = listRuns(app, { kind: "wiki-write", limit: 500 }).length;
    recordCheck(app, "biz", "cases/a", { runId: "r_x", at: new Date().toISOString(), status: "passed", rounds: 1, fixed: 0, rejected: 0, restored: 0, open: [], notes: [], history: [] });
    const r = await recheckPages(app, "biz", { userId: "owner", limit: 2 });
    expect(r.pages).toHaveLength(2);
    expect(r.pages).not.toContain("cases/a");
    expect(r.remaining).toBeGreaterThan(0);
    const runs = listRuns(app, { kind: "wiki-write", limit: 500 });
    expect(runs.length).toBe(before + 2);
    expect(String((runs[0].input as { instructions?: string }).instructions)).toContain("重新核对这一页");
    for (const x of runs.slice(0, 2)) run(app.db, "update runs set status = 'cancelled' where id = ?", x.id);
    // At most RECHECK_MAX however much is asked.
    expect((await recheckPages(app, "biz", { userId: "owner", limit: 999 })).pages.length).toBeLessThanOrEqual(50);
    for (const x of all<{ id: string }>(app.db, "select id from runs where kind = 'wiki-write' and status = 'queued'")) run(app.db, "update runs set status = 'cancelled' where id = ?", x.id);
  });
});
