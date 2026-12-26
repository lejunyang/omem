import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { all, run } from "../../../src/core/db.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { injected, type InjectionBase } from "../../../src/kernel/agent/run/context-inputs.ts";
import { __testHandlers, createRun, registerHandler, startWorker, stopWorker, waitForRun, type RunContext } from "../../../src/kernel/agent/run/runs.ts";
import { carriedBy, carryInjection, injectionUses, markCarried, pruneInjectionUses, settleCarried } from "../../../src/kernel/base/diagnostics/injection-uses.ts";
import { testApp } from "../../helpers.ts";

const DAY = 86400_000;
const day = (days = 0) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
const old = __testHandlers.get("digest");
// 一个进程只起一次运行队列，几条用例共用这个库，每条开始前清掉记录。
let app: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => { app = await testApp(); app.config.timezone = "UTC"; await startWorker(app); });
beforeEach(async () => { await run(app.db, "delete from injection_uses"); });
afterEach(() => new Promise<void>(r => setImmediate(r)));
afterAll(async () => {
  stopWorker();
  if (old) registerHandler("digest", old); else __testHandlers.delete("digest");
  await new Promise<void>(r => setImmediate(r));
  app.db.close();
});

const base = (runId: string | null): InjectionBase => ({ app, runId, beneficiary: "owner", spaceId: "personal", readable: null, tools: new Set(["read_skill", "recall"]), scene: ["chat"], localTools: true });
const lessons = (runId: string | null, ids: string[], more: Partial<InjectionBase> = {}) =>
  injected("memory.lessons", { ...base(runId), ...more, slot: "environment", told: { text: "先写结论。", ids }, canRecall: true });
const skills = (runId: string, names: string[]) =>
  injected("skills.index", { ...base(runId), slot: "environment", entries: names.map(name => ({ name, description: "演示" })), groups: {}, compact: false });
const work = (runId: string) => injected("work.summary", { ...base(runId), slot: "cold", ownerTurn: true, hasItem: false, inject: true, brief: "项目 A 在验收。" });
const uses = async (from = day(-1), to = day(1)) => Object.fromEntries(await injectionUses(app, from, to));
/** 跑完一次运行：`body` 里带内容、用内容，交回的是它的回答。 */
async function finished(body: (ctx: RunContext) => Promise<string> | string) {
  registerHandler("digest", async ctx => ({ summary: await body(ctx) }));
  const job = await createRun(app, { kind: "digest", userId: "owner", title: "核对项目 A" });
  expect(await waitForRun(app, job.id)).toMatchObject({ status: "done" });
  return job.id;
}

it("打开、引用、调用过的算用上，按种类记，跑完才计入", async () => {
  const source = (await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/notes.md", title: "处理经验", text: "先看日志。" })).id;
  const id = await finished(async ({ run: { id } }) => {
    await lessons(id, ["m1", "m2", "m3"]);
    await skills(id, ["pick-report", "look-around"]);
    await injected("cases.focus", { ...base(id), slot: "turn", context: { name: "值班", note: "", valid: "", path: "notes.md", sourceId: source } });
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: id, actor: "agent", role: "assistant", spaceId: "personal", spaces: ["personal"], tools: null })))!;
    await callTool(ctx, "read_source", { source: `src:${source}` });
    await callTool(ctx, "read_skill", { name: "pick-report" }).catch(() => {}); // 这个库里没有它，点了就算调用。
    expect(await uses()).toEqual({});
    return "结论在前（mem:m2）。技能 look-around 没有用。";
  });
  expect(await uses()).toEqual({ "memory.lessons": { carried: 3, used: 1 }, "skills.index": { carried: 2, used: 1 }, "cases.focus": { carried: 1, used: 1 } });
  expect((await carriedBy(app, id)).find(r => r.injection === "skills.index")!.refs).toEqual({ "skill:pick-report": 1, "skill:look-around": 0 });
  expect(await uses(day(-3), day(-2))).toEqual({});
});

it("开头列的材料和页面：打开的、引用的算用上；页面按 [[路径]] 引用也认", async () => {
    const lead = (ref: string) => ({ ref, text: ref });
    await writePage(app, "personal", "ops/gateway", { meta: { title: "网关手册" }, body: "先看日志。" }, { commit: false });
    const id = await finished(async ({ run: { id } }) => {
      await injected("search.opening", { ...base(id), slot: "turn", leads: ["page:personal/ops/gateway", "page:personal/ops/cert", "page:personal/ops", "src:notes-a1", "src:notes-b2"].map(lead), withTools: true });
      const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: id, actor: "agent", role: "assistant", spaceId: "personal", spaces: ["personal"], tools: null })))!;
      await callTool(ctx, "read_page", { page: "ops/gateway" });
      return "先换证书（[[ops/cert|证书]]），见 [记录](src:notes-b2#L3)。";
    });
    expect(await uses()).toEqual({ "search.opening": { carried: 5, used: 3 } });
    expect((await carriedBy(app, id))[0].refs).toEqual({ "page:personal/ops/gateway": 1, "page:personal/ops/cert": 1, "page:personal/ops": 0, "src:notes-a1": 0, "src:notes-b2": 1 });
});

it("只改自己这次运行的，别的运行带过同一条不受影响；失败的运行不计入", async () => {
  const quiet = await finished(async ({ run: { id } }) => { await lessons(id, ["m1"]); return "没有引用。"; });
  await finished(async ({ run: { id } }) => { await lessons(id, ["m1"]); return "按以往的偏好写（mem:m1）。"; });
  expect(await uses()).toEqual({ "memory.lessons": { carried: 2, used: 1 } });
  expect(await carriedBy(app, quiet)).toEqual([{ injection: "memory.lessons", refs: { "mem:m1": 0 } }]);

  registerHandler("digest", async ctx => { await lessons(ctx.run.id, ["m1"]); throw new Error("演示失败"); });
  const job = await createRun(app, { kind: "digest", userId: "owner", title: "核对项目 B" });
  expect(await waitForRun(app, job.id)).toMatchObject({ status: "failed" });
  expect(await uses()).toEqual({ "memory.lessons": { carried: 2, used: 1 } });
});

it("整段的没有人说就不计入，说了才算；用上过的不改回没用上", async () => {
  const said = await finished(async ({ run: { id } }) => { await work(id); return "项目 A 在验收。"; });
  await finished(async ({ run: { id } }) => { await work(id); return "好的。"; });
  expect(await uses()).toEqual({});
  expect([...await markCarried(app, said, ["block:work.summary", "mem:没带过"], false)]).toEqual(["block:work.summary"]);
  expect(await uses()).toEqual({ "work.summary": { carried: 1, used: 0 } });
  await markCarried(app, said, ["block:work.summary"]);
  await markCarried(app, said, ["block:work.summary"], false);
  expect(await uses()).toEqual({ "work.summary": { carried: 1, used: 1 } });
});

it("重答、影子运行和没有运行的不记，怎么写回答的说明也不记；同一次运行带两遍只算一条", async () => {
  const id = await finished(async ({ run: { id } }) => {
    await lessons(id, ["m1"], { trial: true });
    await lessons(null, ["m1"]);
    await carryInjection(app, id, "answers.template", []);
    await skills(id, ["pick-report"]);
    await skills(id, ["pick-report", "look-around"]);
    return "好的。";
  });
  expect(await carriedBy(app, id)).toEqual([{ injection: "skills.index", refs: { "skill:pick-report": 0, "skill:look-around": 0 } }]);
  expect(await uses()).toEqual({ "skills.index": { carried: 2, used: 0 } });
});

it("案例和仓库约定从渲染出的文字里认出每一条", async () => {
  await createSpace(app, { id: "shop-web", name: "示例前端", kind: "repo" });
  await run(app.db, `insert into repo_lessons(id,space_id,text,state,created_by,created_at,updated_at) values('l1','shop-web','先补测试','on','owner','2026-12-01','2026-12-01')`);
  await run(app.db, `insert into reply_samples(id,user_id,channel,chat_id,chat_kind,ask,last_ms,decision,draft,created_at) values('demo-case','owner','lark','oc_demo','p2p','发票抬头怎么改',1,'sent','在订单页改。',?)`, new Date().toISOString());
  await injected("repo.lessons", { ...base("review-run"), slot: "task", readable: ["shop-web"] });
  await injected("cases.near", { ...base("answer-run"), slot: "task", userId: "owner", target: { chatId: "oc_demo", text: "发票抬头怎么改" } });
  expect(await carriedBy(app, "review-run")).toEqual([{ injection: "repo.lessons", refs: { "lesson:l1": 0 } }]);
  expect(await carriedBy(app, "answer-run")).toEqual([{ injection: "cases.near", refs: { "case:demo-case": 0 } }]);
});

it("满 30 天的按天合成一行，合计不变，再清一次也不变", async () => {
  const add = async (id: string, days: number, done: boolean) => {
    await carryInjection(app, id, "memory.lessons", ["mem:a", "mem:b"]);
    await markCarried(app, id, ["mem:a"]);
    if (done) await settleCarried(app, id);
    await run(app.db, "update injection_uses set day=? where run_id=?", day(days), id);
  };
  await add("r1", -40, true); await add("r2", -40, true); await add("r3", -40, false); await add("r4", -5, true);
  const before = await uses(day(-60), day());
  expect(before).toEqual({ "memory.lessons": { carried: 6, used: 3 } });
  for (let i = 0; i < 2; i++) {
    await pruneInjectionUses(app);
    expect(await uses(day(-60), day())).toEqual(before);
    expect(await all(app.db, "select run_id, day, refs, carried, used from injection_uses order by day")).toEqual([
      { run_id: "", day: day(-40), refs: "{}", carried: 4, used: 2 }, { run_id: "r4", day: day(-5), refs: expect.any(String), carried: 2, used: 1 },
    ]);
  }
});
