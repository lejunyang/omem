import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";

/** What the fake reviewer hands in for a run's task (the `tasks` of review_reply_outcomes); every task it was given is kept. */
let hand: (task: string) => unknown[] = () => [];
const tasks: string[] = [];
vi.mock("../../../src/kernel/agent/run/runner.ts", async (orig) => ({
  ...(await orig<typeof import("../../../src/kernel/agent/run/runner.ts")>()),
  runRole: vi.fn(async (app: App, input: { role: string; runId: string; task: string }) => {
    tasks.push(input.task);
    const { callTool, issueToolToken, toolContextForToken } = await import("../../../src/agents/tools.ts");
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: input.runId, actor: "agent", role: input.role, spaceId: "personal", spaces: ["personal"], tools: null, agentProfile: "strong", model: "model-x" })))!;
    const given = hand(input.task);
    const r = given.length ? await callTool(ctx, "review_reply_outcomes", { tasks: given }) : { text: "" };
    return { text: r.text, profileId: "fake", agent: "fake", ai: { profile: "fake" } };
  }),
}));

const { __testHandlers: handlers, getRun } = await import("../../../src/kernel/agent/run/runs.ts");
const { createRun } = await import("../../../src/kernel/agent/run/runs.ts");
const { addMessage, createThread } = await import("../../../src/kernel/agent/session/threads.ts");
const { callTool, issueToolToken, toolContextForToken } = await import("../../../src/agents/tools.ts");
const { all, one, run } = await import("../../../src/core/db.ts");
const { remember } = await import("../../../src/context/memory/store.ts");
const { recordRecalls, markUsed } = await import("../../../src/context/memory/recall-stats.ts");
const { carryInjection, injectionUses, markCarried, settleCarried } = await import("../../../src/kernel/base/diagnostics/injection-uses.ts");
const { writePage } = await import("../../../src/context/wiki/store.ts");
const { createUser } = await import("../../../src/core/users.ts");
const { ensureDefaultSchedules, listSchedules } = await import("../../../src/kernel/runs/scheduler.ts");
const { clearInsightsCache, insights } = await import("../../../src/loops/insights/insights.ts");
const { replyOutcome, replyOutcomeText, reviseReply } = await import("../../../src/loops/chat/reply-outcomes.ts");
const { batchOf, listReplyTasks, reviewTask, scheduleOutcomeReview, startSweepJob, sweepJudge, sweepStatus } = await import("../../../src/loops/improve/outcome-review.ts");
const { runRole } = await import("../../../src/kernel/agent/run/runner.ts");
const { agentProfileSchema } = await import("../../../src/core/config.ts");
const { defineTaskType, listTaskTypes, resolveTaskType, updateTaskType } = await import("../../../src/kernel/agent/run/task-types.ts");
const { testApp } = await import("../../helpers.ts");

const apps: App[] = [];
const HOUR = 3600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
afterEach(() => { hand = () => []; tasks.length = 0; for (const app of apps.splice(0)) app.db.close(); });
/** The sweep's judge is the role's AI: a backend that is there on any machine, answering as the model the fake reviewer reports. */
const fresh = async () => {
  const app = await testApp();
  apps.push(app);
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
  app.config.agents.default = "strong";
  // A stretch is the answers of one local day. The cases place answers 24 to 36 hours back, so the local clock is
  // put at about noon: run at any hour, they fall on the same day (around 05:00 local they straddled midnight).
  const shift = 12 - new Date().getUTCHours();
  app.config.timezone = shift ? `Etc/GMT${shift > 0 ? "-" : "+"}${Math.abs(shift)}` : "Etc/GMT";
  // Whatever the hour the tests run at; the hours have their own case.
  Object.assign(app.config.replies.outcome.review, { fromHour: 0, toHour: 24 });
  return app;
};

/** A conversation; `ask` adds a question and the run that answered it `hours` ago, with a first label already on it. */
async function conversation(app: App, title = "虚构会话") {
  const conversationId = (await createThread(app, { userId: "owner", spaceId: "personal", channel: "web", title })).id;
  const ask = async (hours: number, question: string, answer: string, o: { label?: string; by?: string; confidence?: number | null; userId?: string } = {}) => {
    const q = await addMessage(app, conversationId, "user", question, null, o.userId ? { userId: o.userId } : {});
    const r = await createRun(app, { userId: "owner", kind: "ask", title: question, input: { conversationId } });
    const a = await addMessage(app, conversationId, "assistant", answer, r.id);
    await run(app.db, "update messages set created_at = ? where id = ?", ago(hours + 0.05), q);
    await run(app.db, "update messages set created_at = ? where id = ?", ago(hours), a);
    await run(app.db, "update runs set status = 'done', created_at = ?, finished_at = ?, trigger_by = ? where id = ?", ago(hours + 0.05), ago(hours), o.userId ? `user:${o.userId}` : "user:owner", r.id);
    await run(app.db, "update reply_outcomes set at = ?, due_at = ?, label = ?, \"by\" = ?, confidence = ?, labelled_at = ? where run_id = ?",
      ago(hours), ago(hours - 6), o.label ?? "resolved", o.by ?? "决策模型 A", o.confidence === undefined ? 0.9 : o.confidence, ago(hours - 6), r.id);
    return r.id;
  };
  const says = async (hours: number, text: string, userId?: string) => {
    const id = await addMessage(app, conversationId, "user", text, null, userId ? { userId } : {});
    await run(app.db, "update messages set created_at = ? where id = ?", ago(hours), id);
  };
  return { conversationId, ask, says };
}
const reviewer = async (app: App, runId: string | null, role = "outcome-reviewer") =>
  (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, actor: "agent", role, spaceId: "personal", spaces: ["personal"], tools: null, agentProfile: "strong", model: "model-x" })))!;
const handle = async (app: App, runId: string) => handlers.get("outcome-review")!({ app, run: await getRun(app, runId), signal: new AbortController().signal, event: () => {}, output: () => {} } as never);
const answer = (run_id: string, label: string, why = "依据：之后的那句话", missing?: string) => ({ run_id, label, why, ...(missing ? { missing } : {}) });

async function loggedReads(app: App, runId: string, opened: string[], id = runId) {
  await run(app.db, `insert into search_log(id, at, run_id, user_id, purpose, query, query_hash, opened)
    values(?,?,?,'owner','answer','报销','demo',?)`, id, ago(30), runId, JSON.stringify(opened));
}

describe("回扫回答", () => {
  it("从最早的开始，一段是一个会话当天的回答；几个短会话可以一起；满一天才扫；一次只排一段；默认开着", async () => {
    const app = await fresh();
    const a = await conversation(app, "会话甲"), b = await conversation(app, "会话乙");
    const a1 = await a.ask(30, "退款申请页上周的 UV 是多少？", "上周 UV 是 1,284。");
    const a2 = await a.ask(29.5, "要日均的", "日均 183。");
    const b1 = await b.ask(29, "排期表在哪？", "在项目 A 的文档里。");
    await a.ask(5, "今天的呢？", "今天还没出数。");
    const [r] = await scheduleOutcomeReview(app);
    expect(batchOf(r.input).map((p) => p.runId)).toEqual([a1, a2, b1]);
    expect(r.title).toBe("回扫回答（2 个会话，3 次回答）");
    expect(await scheduleOutcomeReview(app)).toEqual([]);
    expect((await sweepStatus(app)).pending).toBe(3);
    await ensureDefaultSchedules(app);
    expect((await listSchedules(app)).find((s) => s.kind === "outcome-review")).toMatchObject({ enabled: true });
  });

  it("材料：整段对话按时间排，回答标着 id，成员说的话署他的名字，不给第一遍的标注；之前的件和类型清单都在", async () => {
    const app = await fresh();
    await createUser(app, { id: "xiaowang", name: "小王" });
    const c = await conversation(app);
    const r1 = await c.ask(30, "退款申请页上周的 UV 是多少？", "上周 UV 是 1,284。", { userId: "xiaowang", label: "followup" });
    await c.says(29.9, "PC 和移动端分开", "xiaowang");
    await defineTaskType(app, { name: "取数分析", description: "从数据平台查数", by: "owner" });
    await run(app.db, "insert into reply_tasks(id, place, conversation_id, first_at, last_at, title, outcome, created_at, updated_at) values('rt_old', ?, ?, ?, ?, '上上周的退款 UV', 'done', ?, ?)", c.conversationId, c.conversationId, ago(50), ago(49), ago(49), ago(49));
    const task = await reviewTask(app, [{ runId: r1 }]);
    expect(task).toMatch(/\*\*回答 r[0-9a-z]+\*\*（答小王，成员）：上周 UV 是 1,284。/);
    expect(task).toContain("小王：PC 和移动端分开");
    expect(task).not.toContain("本人：PC 和移动端分开");
    expect(task).not.toContain("被追问");
    expect(task).toContain("件 rt_old「上上周的退款 UV」");
    expect(task).toContain("- 取数分析：从数据平台查数");
    expect(task.indexOf("上周 UV 是 1,284")).toBeLessThan(task.indexOf("PC 和移动端分开"));
  });

  it("每次回答下面只列本次带上的记忆和打开的普通页，同文的回答也各有自己的清单", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const first = await c.ask(30, "报销要留什么？", "请保留凭据。");
    const next = await c.ask(29, "出差呢？", "请保留凭据。");
    const pref = await remember(app, { spaceId: "personal", kind: "preference", content: "先写结论。", createdBy: "user" });
    const fact = await remember(app, { spaceId: "personal", kind: "fact", content: "报销要留凭据。".repeat(12) + "末尾", createdBy: "user" });
    await recordRecalls(app, [pref.id], { runId: first, via: "lesson" });
    await recordRecalls(app, [fact.id], { runId: first, via: "passive" });
    await recordRecalls(app, [fact.id], { runId: next, via: "recall" });
    await recordRecalls(app, [pref.id], { runId: next, purpose: "upkeep" });
    for (const [slug, kind] of [["guide/travel", "guide"], ["state/work", "page"], ["example", "case"], ["people/member", "page"]]) {
      await writePage(app, "personal", slug, { meta: { title: "报销", kind }, body: "请保留凭据。" }, { commit: false });
    }
    const page = "page:personal/guide/travel";
    await loggedReads(app, first, [page, "src:source", "page:personal/example", "page:personal/state/work", "page:personal/people/member"]);
    await loggedReads(app, first, [page], "again");
    const task = await reviewTask(app, [{ runId: first }, { runId: next }]);
    const [a, b] = task.split(`**回答 ${next}**`);
    expect(a).toContain(`mem:${pref.id}（lesson）先写结论。`);
    expect(a).toContain(`mem:${fact.id}（passive）报销要留凭据。`);
    expect(a).not.toContain("末尾");
    expect(a.match(/page:\S+/g)).toEqual([page]);
    expect(b).toContain(`mem:${fact.id}（recall）`);
    expect(b).not.toContain(pref.id);
    expect(b).not.toContain(page);
  });

  it("清单各自截到 12 条记忆和 8 个页面，截掉的和其他回答的标记都忽略并提示", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const runId = await c.ask(30, "差旅报销怎么办？", "请保留凭据。");
    const other = await c.ask(29, "住宿呢？", "附上发票。");
    const ids = await seqMap(Array.from({ length: 14 }), async (_, i) => (await remember(app, { spaceId: "personal", kind: "fact", content: `第 ${i} 项凭据`, createdBy: "user" })).id);
    await recordRecalls(app, ids, { runId, via: "lesson" });
    await recordRecalls(app, [ids[0]], { runId, via: "recall" });
    await recordRecalls(app, [ids[0]], { runId: other, via: "passive" });
    await markUsed(app, runId, [ids[1]]);
    const pages = Array.from({ length: 9 }, (_, i) => `page:personal/guide/${i}`);
    await loggedReads(app, runId, pages);
    await loggedReads(app, other, ["page:personal/other"]);
    const [sweep] = await scheduleOutcomeReview(app);
    const task = await reviewTask(app, batchOf(sweep.input));
    expect(task).toContain(`mem:${ids[0]}（lesson、recall）`);
    expect(task).toContain(`mem:${ids[11]}`);
    expect(task).not.toContain(ids[12]);
    expect(task).toContain("另有 2 条记忆");
    expect(task).toContain(pages[7]);
    expect(task).not.toContain(pages[8]);
    expect(task).toContain("另有 1 条页面");
    const ignored = [`mem:${ids[12]}`, pages[8], "page:personal/other", "src:source"];
    const helped = [`mem:${ids[0]}`, pages[7], pages[7], ...ignored];
    const ctx = await reviewer(app, sweep.id);
    const args = { tasks: [{ title: "差旅报销", type: "咨询答疑", new_type: { description: "咨询办理流程" }, outcome: "done",
      answers: [{ ...answer(runId, "resolved"), helped }, answer(other, "resolved")] }] };
    const submitted = await callTool(ctx, "review_reply_outcomes", args);
    expect(submitted.text).toContain("已忽略");
    for (const ref of ignored) expect(submitted.text).toContain(ref);
    expect(submitted.text).toContain("都交齐了");
    expect((await callTool(ctx, "review_reply_outcomes", args)).text).toContain("已经交过了");
    expect(await all(app.db, "select memory_id, run_id, via from memory_recalls where helped = 1 order by id")).toEqual([
      { memory_id: ids[0], run_id: runId, via: "lesson" }, { memory_id: ids[0], run_id: runId, via: "recall" },
    ]);
    expect(await all(app.db, "select memory_id, helped from memory_recalls where used = 1")).toEqual([{ memory_id: ids[1], helped: 0 }]);
    expect(await all(app.db, "select * from page_helps")).toEqual([{ space_id: "personal", slug: "guide/7", day: (await replyOutcome(app, runId))!.at.slice(0, 10), n: 1 }]);
  });

  it("提示里自动带上的案例、技能和整段也列给回扫，标了用上或没用上就记到那次运行", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const runId = await c.ask(30, "差旅报销怎么办？", "请保留凭据，按项目 A 的进度交。"), other = await c.ask(29, "住宿呢？", "附上发票。");
    await run(app.db, "insert into repo_lessons(id,space_id,text,state,created_by,created_at,updated_at) values('l1','personal','金额先核对两遍','on','owner','2026-12-01','2026-12-01')");
    await carryInjection(app, runId, "repo.lessons", ["lesson:l1"]);
    await carryInjection(app, runId, "skills.index", Array.from({ length: 9 }, (_, i) => `skill:s${i}`));
    await markCarried(app, runId, ["skill:s3"]);
    for (const id of ["work.summary", "items.focus", "people.context"]) await carryInjection(app, runId, id, undefined);
    await carryInjection(app, other, "work.summary", undefined);
    for (const id of [runId, other]) await settleCarried(app, id);
    const [sweep] = await scheduleOutcomeReview(app);
    const task = await reviewTask(app, batchOf(sweep.input));
    expect(task).toContain("lesson:l1 金额先核对两遍");
    expect(task).toContain("skill:s3");
    expect(task).not.toContain("skill:s4"); // 成串的目录只列打开过的
    const blocks = task.match(/整段的：(.+)/)![1];
    expect([...blocks.matchAll(/block:([\w.]+)（([^）]+)）/g)].map(m => m[1]).sort()).toEqual(["items.focus", "people.context", "work.summary"]);
    expect(blocks).not.toContain("undefined");
    const submitted = await callTool(await reviewer(app, sweep.id), "review_reply_outcomes", { tasks: [{ title: "差旅报销", type: "咨询答疑", new_type: { description: "咨询办理流程" }, outcome: "done",
      answers: [{ ...answer(runId, "resolved"), helped: ["block:work.summary", "lesson:l1", "case:没带过"], unused: ["block:items.focus", "skill:s3"] }, answer(other, "resolved")] }] });
    expect(submitted.text).toContain("已忽略：case:没带过");
    const today = new Date().toISOString().slice(0, 10), days = (n: number) => new Date(Date.parse(today) + n * 86400_000).toISOString().slice(0, 10);
    expect(Object.fromEntries(await injectionUses(app, days(-1), days(1)))).toEqual({
      "repo.lessons": { carried: 1, used: 1 }, "skills.index": { carried: 9, used: 1 }, "work.summary": { carried: 1, used: 1 }, "items.focus": { carried: 1, used: 0 },
    });
  });

  it("同一天两次回答用到同一页，按原回答日累计两次", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const ids = [await c.ask(30, "报销要什么？", "保留凭据。"), await c.ask(30, "怎么交？", "附上凭据。")];
    const page = "page:personal/guide/travel";
    for (const id of ids) await loggedReads(app, id, [page]);
    const [sweep] = await scheduleOutcomeReview(app);
    hand = () => [{ title: "差旅报销", type: "咨询答疑", new_type: { description: "咨询办理流程" }, outcome: "done",
      answers: ids.map(id => ({ ...answer(id, "resolved"), helped: [page] })) }];
    expect(await handle(app, sweep.id)).toMatchObject({ swept: 2 });
    expect(await all(app.db, "select day, n from page_helps")).toEqual([{ day: (await replyOutcome(app, ids[0]))!.at.slice(0, 10), n: 2 }]);
  });

  it("交结论：分件、标注和缺的是什么、类型（没有的自动建）、查数记录；同意第一遍的记同意，不同的改判；本人标的不动", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const r1 = await c.ask(30, "退款申请页上周的 UV 是多少？分 PC 和移动端", "上周 UV 是 1,284。", { label: "followup" });
    const r2 = await c.ask(29.5, "我说了要分 PC 和移动端", "PC 912，移动端 372。", { label: "resolved" });
    const r3 = await c.ask(29, "排期表在哪？", "在项目 A 的文档里。", { by: "本人", label: "corrected" });
    const [sweep] = await scheduleOutcomeReview(app);
    hand = () => [
      { title: "退款申请页上周的 UV，分端", answers: [answer(r1, "supplement", "他原话要分端，回答没分", "没分 PC 和移动端"), answer(r2, "resolved")], outcome: "done", type: "取数分析", new_type: { description: "从数据平台、日志查数和明细" }, topics: ["退款改造", "UV"],
        queries: [{ run_id: r2, question: "退款申请页上周的 UV，分 PC 和移动端", definition: "上周一到周日，按天去重后相加", sources: ["埋点平台：refund_apply_view"], result: "PC 912，移动端 372" }] },
      { title: "排期表在哪", answers: [answer(r3, "resolved")], outcome: "done", type: "咨询答疑", new_type: { description: "问在哪、怎么用、是什么" } },
    ];
    expect(await handle(app, sweep.id)).toMatchObject({ quiet: true, swept: 3, tasks: 2, left: 0 });
    expect(await replyOutcome(app, r1)).toMatchObject({ label: "supplement", missing: "没分 PC 和移动端", swept: true, first: { label: "followup" }, revised: { label: "supplement", by: "回扫（strong · model-x）" }, checked: { verdict: "revised", pick: "sweep" } });
    expect(await replyOutcome(app, r2)).toMatchObject({ label: "resolved", revised: null, checked: { verdict: "confirmed", pick: "sweep" } });
    expect(replyOutcomeText((await replyOutcome(app, r2))!)).toContain("回扫（strong · model-x）同意");
    expect(await replyOutcome(app, r3)).toMatchObject({ label: "corrected", revised: null, swept: true });
    const [t2, t1] = await listReplyTasks(app, { limit: 10 });
    expect(t1).toMatchObject({ title: "退款申请页上周的 UV，分端", type: "取数分析", rounds: 2, supplements: 1, corrections: 0, outcome: "done", topics: ["退款改造", "UV"], asker_kind: "owner" });
    expect(t2).toMatchObject({ title: "排期表在哪", type: "咨询答疑" });
    expect((await listTaskTypes(app)).map((t) => [t.name, t.definedBy])).toEqual([["取数分析", "agent"], ["咨询答疑", "agent"]]);
    expect(await one(app.db, "select question, definition, sources, task_id from data_queries where run_id = ?", r2)).toMatchObject({ question: "退款申请页上周的 UV，分 PC 和移动端", sources: JSON.stringify(["埋点平台：refund_apply_view"]), task_id: t1.id });
    // Each answer once; only this stretch's; only the reviewer, inside a sweep run.
    const again = await callTool(await reviewer(app, sweep.id), "review_reply_outcomes", { tasks: [{ title: "再交一次", answers: [answer(r1, "resolved")], outcome: "done", type: "取数分析" }] });
    expect(again.text).toContain("已经交过了");
    expect((await callTool(await reviewer(app, sweep.id, "coach"), "review_reply_outcomes", { tasks: [{ title: "换个角色", answers: [answer(r1, "resolved")], outcome: "done", type: "取数分析" }] })).isError).toBe(true);
    expect((await callTool(await reviewer(app, null), "review_reply_outcomes", { tasks: [{ title: "不在回扫里", answers: [answer(r1, "resolved")], outcome: "done", type: "取数分析" }] })).isError).toBe(true);
    // The owner still has the last word.
    await reviseReply(app, r1, "next", "本人", "其实是后来才想到的");
    expect((await replyOutcome(app, r1))!.label).toBe("next");
  });

  it("交得不对的件退回原因：不在这一段、类型不存在又没给新建、跨会话；没交的下一段再看，两回都没交按第一遍留着", async () => {
    const app = await fresh();
    const a = await conversation(app, "会话甲"), b = await conversation(app, "会话乙");
    const a1 = await a.ask(30, "问题一", "回答一");
    const b1 = await b.ask(29, "问题二", "回答二");
    const [sweep] = await scheduleOutcomeReview(app);
    const ctx = await reviewer(app, sweep.id);
    const out = await callTool(ctx, "review_reply_outcomes", { tasks: [
      { title: "跨两个会话", answers: [answer(a1, "resolved"), answer(b1, "resolved")], outcome: "done", type: "随便" },
      { title: "没有这个类型", answers: [answer(a1, "resolved")], outcome: "done", type: "不存在的类型" },
      { title: "不在这一段", answers: [answer("r_other", "resolved")], outcome: "done", type: "不存在的类型" },
    ] });
    expect(out.text).toContain("在不同的会话");
    expect(out.text).toContain("没有类型「不存在的类型」");
    expect(out.text).toContain("不在这一段要判的回答里");
    expect(out.text).toContain(`还没交的回答：${a1}、${b1}`);
    hand = () => [];
    await handle(app, sweep.id);
    expect(await one(app.db, "select sweep_tries, swept_at from reply_outcomes where run_id = ?", a1)).toMatchObject({ sweep_tries: 1, swept_at: null });
    await run(app.db, "update runs set status = 'done' where id = ?", sweep.id);
    const [again] = await scheduleOutcomeReview(app);
    await handle(app, again.id);
    expect(await one(app.db, "select sweep_tries from reply_outcomes where run_id = ?", a1)).toMatchObject({ sweep_tries: 2 });
    expect(await replyOutcome(app, a1)).toMatchObject({ label: "resolved", swept: true, checked: null });
  });

  it("接着之前的件：写它的 id 就并进去，轮数和缺的跟着算", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const r1 = await c.ask(53, "退款申请页上周的 UV", "1,284");
    const [s1] = await scheduleOutcomeReview(app, Date.now() - 24 * HOUR);
    hand = () => [{ title: "退款申请页 UV", answers: [answer(r1, "resolved")], outcome: "unfinished", note: "还要分端", type: "取数分析", new_type: { description: "从数据平台查数" } }];
    await handle(app, s1.id);
    await run(app.db, "update runs set status = 'done' where id = ?", s1.id);
    const r2 = await c.ask(30, "分一下 PC 和移动端", "PC 912，移动端 372");
    const [s2] = await scheduleOutcomeReview(app);
    const id = (await listReplyTasks(app, { limit: 5 }))[0].id;
    expect(tasks.length).toBe(1);
    hand = (task) => (task.includes(`件 ${id}「退款申请页 UV」`) ? [{ task: id, title: "退款申请页 UV，分端", answers: [answer(r2, "next")], outcome: "done", type: "取数分析" }] : []);
    await handle(app, s2.id);
    expect(await listReplyTasks(app, { limit: 5 })).toMatchObject([{ id, title: "退款申请页 UV，分端", rounds: 2, outcome: "done" }]);
  });

  it("类型两级：细类挂在大类下，本人删掉的不再自动建，一段最多新建三个，合并后件跟过去", async () => {
    const app = await fresh();
    const top = await defineTaskType(app, { name: "问题排查", description: "查出问题出在哪", by: "owner" });
    const alarm = await defineTaskType(app, { name: "报警排查", parent: "问题排查", description: "按报警查", by: "agent" });
    expect(alarm.parentId).toBe(top.id);
    await expect(() => defineTaskType(app, { name: "更细的", parent: "报警排查", description: "第三级", by: "agent" })).rejects.toThrow(/只有两级/);
    const dropped = await defineTaskType(app, { name: "闲聊", description: "无关", by: "agent" });
    await updateTaskType(app, dropped.id, { status: "dropped", note: "不是工作" });
    await expect(() => defineTaskType(app, { name: "闲聊", description: "再建", by: "agent" })).rejects.toThrow(/删掉过/);
    const c = await conversation(app);
    const ids = [await c.ask(30, "一", "一"), await c.ask(29.9, "二", "二"), await c.ask(29.8, "三", "三"), await c.ask(29.7, "四", "四")];
    const [sweep] = await scheduleOutcomeReview(app);
    const out = await callTool(await reviewer(app, sweep.id), "review_reply_outcomes", { tasks: ids.map((id, i) => ({ title: `第 ${i + 1} 件`, answers: [answer(id, "resolved")], outcome: "done", type: `新类型${i}`, new_type: { description: "一句定义" } })) });
    expect(out.text).toContain("已经新建了 3 个类型");
    const merged = await updateTaskType(app, (await resolveTaskType(app, "新类型0"))!.id, { mergeInto: "问题排查" });
    expect(merged.status).toBe("merged");
    expect((await resolveTaskType(app, "新类型0"))!.name).toBe("问题排查");
    expect((await listReplyTasks(app, { limit: 10 })).filter((t) => t.type === "问题排查")).toHaveLength(1);
  });

  it("回补：补登记更早的回答（先标没判），按条数上限停；reset 清掉回扫的结论重扫", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const old = await c.ask(24 * 40, "很早以前的问题", "很早以前的回答");
    await run(app.db, "delete from reply_outcomes where run_id = ?", old);
    const recent = await c.ask(30, "最近的问题", "最近的回答");
    const s = await startSweepJob(app, { since: ago(24 * 45), limit: 1 });
    expect(s.registered).toBe(1);
    expect(await replyOutcome(app, old)).toMatchObject({ label: "unjudged" });
    const [sweep] = await all<{ id: string }>(app.db, "select id from runs where kind = 'outcome-review'");
    expect(batchOf((await getRun(app, sweep.id)).input).map((p) => p.runId)).toEqual([old]);
    hand = () => [{ title: "很早以前的事", answers: [answer(old, "resolved")], outcome: "done", type: "咨询答疑", new_type: { description: "问在哪、是什么" } }];
    await handle(app, sweep.id);
    expect(await replyOutcome(app, old)).toMatchObject({ label: "resolved", first: { label: "unjudged" }, swept: true });
    await run(app.db, "update runs set status = 'done' where id = ?", sweep.id);
    // The job's limit is reached: it ends, and the regular days go on (the stretch that ended queued the next).
    const next = await getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind = 'outcome-review' and status = 'queued'"))!.id);
    expect((await sweepStatus(app)).job).toBeNull();
    expect(batchOf(next.input).map((p) => p.runId)).toEqual([recent]);
    await run(app.db, "update runs set status = 'done' where id = ?", next.id);
    const again = await startSweepJob(app, { since: ago(24 * 45), until: ago(24 * 30), reset: true });
    expect(again.reset).toBe(1);
    expect(await replyOutcome(app, old)).toMatchObject({ label: "unjudged", swept: false, taskId: null, revised: null });
    expect(await one(app.db, "select count(*) n from reply_tasks")).toMatchObject({ n: 0 });
  });

  it("回补时一段交完马上排下一段，不等巡检；什么都没交的不接着排", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const d1 = await c.ask(24 * 40, "第一天的问题", "第一天的回答");
    const d2 = await c.ask(24 * 39, "第二天的问题", "第二天的回答");
    await startSweepJob(app, { since: ago(24 * 45) });
    const [first] = await all<{ id: string }>(app.db, "select id from runs where kind = 'outcome-review'");
    expect(batchOf((await getRun(app, first.id)).input).map((p) => p.runId)).toEqual([d1]);
    await run(app.db, "update runs set status = 'running' where id = ?", first.id);
    hand = () => [{ title: "第一天的事", answers: [answer(d1, "resolved")], outcome: "done", type: "咨询答疑", new_type: { description: "问在哪、是什么" } }];
    await handle(app, first.id);
    const queued = await all<{ id: string }>(app.db, "select id from runs where kind = 'outcome-review' and status = 'queued'");
    expect(queued).toHaveLength(1);
    expect(batchOf((await getRun(app, queued[0].id)).input).map((p) => p.runId)).toEqual([d2]);
    // Nothing handed in: the patrol picks it up again, not the run itself.
    await run(app.db, "update runs set status = 'running' where id = ?", queued[0].id);
    hand = () => [];
    await handle(app, queued[0].id);
    expect(await all(app.db, "select id from runs where kind = 'outcome-review' and status = 'queued'")).toHaveLength(0);
  });

  it("数据页按回扫后的结果算：接着往下算有用、要补充单列，给出回扫同意第一遍的占比", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const r1 = await c.ask(30, "一", "一", { label: "resolved" });
    const r2 = await c.ask(29.9, "二", "二", { label: "followup" });
    const r3 = await c.ask(29.8, "三", "三", { label: "resolved" });
    const [sweep] = await scheduleOutcomeReview(app);
    hand = () => [{ title: "一件事", answers: [answer(r1, "resolved"), answer(r2, "next"), answer(r3, "supplement", "漏了", "没给时间段")], outcome: "done", type: "取数分析", new_type: { description: "从数据平台查数" } }];
    await handle(app, sweep.id);
    clearInsightsCache(app);
    const quality = (await insights(app, "owner", {})).sections.find((x) => x.id === "quality")!;
    const value = (key: string) => quality.metrics.find((m) => m.key === key)?.value;
    expect(value("quality:reply:对话里的回答:resolved")).toBe(1);
    expect(value("quality:reply:对话里的回答:next")).toBe(1);
    expect(value("quality:reply:对话里的回答:supplement")).toBe(1);
    expect(value("quality:reply:对话里的回答:followup")).toBeUndefined();
    expect(value("quality:reply:rate")).toBe(66.7);
    expect(value("quality:reply:checked")).toBe(3);
    expect(value("quality:reply:agree")).toBe(33.3);
    expect(quality.metrics.find((m) => m.key === "quality:reply:checked")?.label).toBe("回扫过的");
  });

  it("判官固定：只用角色设的 AI，它用不了就不排、不换别的，停久了告诉本人；结论记下是谁判的", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const r1 = await c.ask(30, "一", "一");
    expect(await sweepJudge(app)).toMatchObject({ name: "model-x", ai: "strong · model-x", blocked: null });
    app.config.agents.capacity.limits = [{ profile: "strong", max: 0 }];
    expect((await sweepStatus(app)).judge.blocked).toContain("并行上限");
    const at = Date.now();
    expect(await scheduleOutcomeReview(app, at)).toEqual([]);
    expect(await all(app.db, "select id from notifications where title = '回扫回答停着'")).toHaveLength(0);
    // Still out half a day later: said once, not at every tick.
    expect(await scheduleOutcomeReview(app, at + 13 * HOUR)).toEqual([]);
    expect(await scheduleOutcomeReview(app, at + 14 * HOUR)).toEqual([]);
    const told = await all<{ body: string }>(app.db, "select body from notifications where title = '回扫回答停着'");
    expect(told).toHaveLength(1);
    expect(told[0].body).toContain("strong · model-x");
    expect(told[0].body).toContain("1 次回答在等");
    app.config.agents.capacity.limits = [];
    const [sweep] = await scheduleOutcomeReview(app);
    hand = () => [{ title: "一件事", answers: [answer(r1, "resolved")], outcome: "done", type: "咨询答疑", new_type: { description: "问在哪、是什么" } }];
    await handle(app, sweep.id);
    expect(vi.mocked(runRole).mock.lastCall![1]).toMatchObject({ role: "outcome-reviewer", ownAI: true, fixedAI: true });
    expect(await replyOutcome(app, r1)).toMatchObject({ swept: true, judge: "model-x" });
    expect(await one(app.db, "select swept_by from reply_outcomes where run_id = ?", r1)).toEqual({ swept_by: "strong · model-x" });
  });

  it("换了判官：rejudge 只重判别的模型判的和没交出结论的；数据页按判官分开，前后两段判官不同就不比", async () => {
    const app = await fresh();
    const c = await conversation(app);
    const r1 = await c.ask(30, "一", "一"), r2 = await c.ask(29.9, "二", "二"), r3 = await c.ask(29.8, "三", "三");
    const [sweep] = await scheduleOutcomeReview(app);
    hand = () => [r1, r2].map((id, i) => ({ title: `第 ${i + 1} 件`, answers: [answer(id, i ? "corrected" : "resolved")], outcome: "done", type: "咨询答疑", new_type: { description: "问在哪、是什么" } }));
    await handle(app, sweep.id);
    // The stretch that ended queued the next one for r3: take it as run and given up on.
    await run(app.db, "update runs set status = 'done' where kind = 'outcome-review'");
    // r2 was read by another model (under an older setting); r3 was given up on.
    await run(app.db, "update reply_outcomes set swept_by = 'other · Model_Y' where run_id = ?", r2);
    await run(app.db, "update reply_outcomes set swept_at = ?, sweep_tries = 2 where run_id = ?", ago(1), r3);
    expect(await replyOutcome(app, r2)).toMatchObject({ judge: "model-y" });
    expect(await replyOutcome(app, r3)).toMatchObject({ swept: true, judge: null });
    clearInsightsCache(app);
    const quality = (await insights(app, "owner", { compare: true })).sections.find((x) => x.id === "quality")!;
    const metric = (key: string) => quality.metrics.find((m) => m.key === key);
    expect(quality.judges).toEqual(["model-x", "model-y"]);
    expect(metric("quality:reply:judge:model-x:n")).toMatchObject({ value: 1, cell: { table: "回扫的判官", row: "model-x" } });
    expect(metric("quality:reply:judge:model-x:rate")?.value).toBe(100);
    expect(metric("quality:reply:judge:model-y:rate")?.value).toBe(0);
    expect(quality.notes.join("\n")).toContain("由 2 个模型回扫过（model-x 1 次、model-y 1 次）");
    // The period before had no sweep: the reply numbers are not set against it.
    expect(metric("quality:reply:rate")?.previous).toBeUndefined();
    expect(quality.notes.join("\n")).toContain("回复的结果不和上一段比");
    const again = await startSweepJob(app, { since: ago(24 * 3), rejudge: true });
    expect(again.reset).toBe(2);
    expect(await replyOutcome(app, r1)).toMatchObject({ swept: true, judge: "model-x" });
    expect(await replyOutcome(app, r2)).toMatchObject({ swept: false, judge: null, taskId: null });
    expect(batchOf((await getRun(app, again.queued[0])).input).map((p) => p.runId)).toEqual([r2, r3]);
  });

  it("只在设定的时段里排：时段外不排新的一段，时段里一段交完接着排；跨零点的时段、同一个钟点算全天", async () => {
    const app = await fresh();
    app.config.timezone = "UTC";
    const a = await conversation(app, "会话甲"), b = await conversation(app, "会话乙");
    const a1 = await a.ask(60, "一", "一");
    const b1 = await b.ask(59, "二", "二");
    const hour = new Date().getUTCHours();
    const review = app.config.replies.outcome.review;
    // One conversation's stretch to a run here, so that a second stretch is left to queue.
    Object.assign(review, { batch: 1, fromHour: (hour + 1) % 24, toHour: (hour + 2) % 24 || 24 });
    expect((await sweepStatus(app)).hours).toMatchObject({ open: false });
    expect(await scheduleOutcomeReview(app)).toEqual([]);
    expect((await startSweepJob(app, { since: ago(24 * 5) })).queued).toEqual([]);
    Object.assign(review, { fromHour: hour, toHour: hour + 1 });
    expect((await sweepStatus(app)).hours).toMatchObject({ from: hour, open: true });
    const [sweep] = await scheduleOutcomeReview(app);
    expect(batchOf(sweep.input).map((p) => p.runId)).toEqual([a1]);
    hand = () => [{ title: "一件事", answers: [answer(a1, "resolved")], outcome: "done", type: "咨询答疑", new_type: { description: "问在哪、是什么" } }];
    await handle(app, sweep.id);
    const queued = await all<{ id: string }>(app.db, "select id from runs where kind = 'outcome-review' and status = 'queued' and id != ?", sweep.id);
    expect(await seqMap(queued, async (r) => batchOf((await getRun(app, r.id)).input).map((p) => p.runId))).toEqual([[b1]]);
    // Over midnight, and the whole day.
    Object.assign(review, { fromHour: (hour + 23) % 24, toHour: (hour + 1) % 24 });
    expect((await sweepStatus(app)).hours.open).toBe(true);
    Object.assign(review, { fromHour: (hour + 1) % 24, toHour: hour });
    expect((await sweepStatus(app)).hours.open).toBe(false);
    Object.assign(review, { fromHour: (hour + 5) % 24, toHour: (hour + 5) % 24 });
    expect((await sweepStatus(app)).hours.open).toBe(true);
  });
});

it("回扫的今日额度从本地零点开始，换夏令时或在非整秒查询都不少算不多算", async () => {
  const app = await fresh();
  for (const [zone, midnight, noon] of [
    ["America/New_York", "2026-03-08T05:00:00.000Z", "2026-03-08T16:00:00.500Z"],
    ["America/New_York", "2026-11-01T04:00:00.000Z", "2026-11-01T17:00:00.500Z"],
    ["Asia/Kathmandu", "2026-12-31T18:15:00.000Z", "2027-01-01T06:15:00.500Z"],
  ]) {
    app.config.timezone = zone;
    for (const ms of [-1, 0, 7200_000]) {
      const at = new Date(Date.parse(midnight) + ms).toISOString();
      await run(app.db, "insert into reply_outcomes(run_id,at,due_at,swept_at) values(?,?,?,?)", at, at, at, at);
    }
    expect.soft((await sweepStatus(app, Date.parse(noon))).sweptToday, midnight).toBe(2);
  }
});
