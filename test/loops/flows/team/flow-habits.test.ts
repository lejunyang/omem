import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { all, one, run } from "../../../../src/core/db.ts";
import { effectsView } from "../../../../src/context/items/tracking/effects/view.ts";
import { decideProposal, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import { listFlows, readFlow, saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { ownerAction, startFlow, stopFlow } from "../../../../src/loops/flows/engine.ts";
import { alike } from "../../../../src/loops/flows/team/habits.ts";
import { reviewTemplates } from "../../../../src/loops/flows/team/template-proposal.ts";
import { changeStep } from "../../../../src/loops/flows/team/steps.ts";
import type { Step } from "../../../../src/loops/flows/team/step-schema.ts";
import { close, team } from "./team-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let t: Awaited<ReturnType<typeof team>>, minute = 0;
/** 十二月某天北京时间十点多；21 日是周一。每件事错开一分钟开始，先后才分得清。 */
const day = (d: number) => vi.setSystemTime(Date.UTC(2026, 11, d, 3, minute = 0));
beforeEach(async () => { vi.useFakeTimers({ toFake: ["Date"] }); day(21); t = await team(); t.app.config.timezone = "Asia/Shanghai"; await saveFlow(t.app, RAW, "owner"); });
afterEach(async () => { vi.useRealTimers(); await close(t); });

const RAW = `# 团队的交付流程
id: ship
name: 需求交付
space: team
stages:
  - id: code # 写代码
    name: 开发
    by: owner
    done: confirm
  - id: look
    name: 视觉验收
    by: { person: wang }
  - id: test
    name: 测试
    by: { person: wang }
    gate: confirm
  - id: release
    name: 上线
    by: wait
`;
/** 小林的一件新需求，开始走流程，改几处步骤。 */
async function need(title: string, ...steps: Step[]) {
  vi.setSystemTime(Date.UTC(2026, 11, new Date().getUTCDate(), 3, ++minute));
  const id = await t.item(title);
  await startFlow(t.app, id, "ship", { actor: "owner", userId: "lin" });
  for (const s of steps) await changeStep(t.app, id, s, "lin");
  return id;
}
const drop: Step = { op: "remove", stage: "look" };
const proposals = () => all<{ id: string; state: string; title: string; version: string; origin: string; to_scope: string }>(t.app.db, "select id,state,title,version,origin,to_scope from proposals where kind='flow-template' order by created_at,id");
const waiting = async () => (await proposals()).filter(p => p.state === "pending");
const decide = (p: { id: string; version: string }, action: "adopt" | "reject" | "undo", by = "lead") => decideProposal(t.app, { userId: by, runId: null }, { kind: "flow-template", id: p.id }, { action, version: p.version, note: "" });
const raw = () => listFlows(t.app).find(f => f.id === "ship")!.raw;
const names = async () => (await readFlow(t.app, "ship")).stages.map(s => s.name);

describe("同一处连着三件都这样改，提议改模板", () => {
  it("两件不提，第三件以后提一条，写清是哪几件、和模板差在哪；点了就改好，注释还在，能撤回", async () => {
    await need("导出按钮", drop); await need("发票抬头", drop);
    await reviewTemplates(t.app);
    expect(await proposals()).toEqual([]);
    await need("列表筛选", drop); day(22);
    await reviewTemplates(t.app); await reviewTemplates(t.app);
    expect(await waiting()).toMatchObject([{ title: "流程「需求交付」：去掉「视觉验收」" }]);
    const [p] = await waiting(), detail = await readProposalDetail(t.app, { userId: "lead", runId: null }, { kind: "flow-template", id: p.id });
    expect(JSON.parse(p.origin)).toMatchObject({ type: "host", userId: "lead" });
    expect(detail.actions).toContain("adopt");
    expect(detail.diff[0].before!.split("\n\n")).toEqual(["**开发**：事项主人来做；轮到就来找事项主人，做完要事项主人点头", "**视觉验收**：小王来做；轮到就发卡片给小王，小王说做完了就算做完", "**测试**：小王来做；开始前先问事项主人，小王说做完了就算做完", "**上线**：只等进展；轮到就开始等，交了结果就算做完"]);
    expect(detail.diff[0].after).toBe(detail.diff[0].before!.replace(/\*\*视觉验收.*\n\n/, ""));
    // 成员自己的事项，管理者不一定打得开：只写几件。
    expect(detail.diff[1].after).toBe("最近连着的 3 件：3 件没有外部单子，标题不写在这里");
    await decide(p, "adopt");
    expect(await names()).toEqual(["开发", "测试", "上线"]);
    expect(raw()).toBe(RAW.replace(/ {2}- id: look\n {4}name: 视觉验收\n {4}by: \{ person: wang \}\n/, ""));
    expect((await readFlow(t.app, "ship")).stages[1].needs).toEqual(["code"]);
    const done = (await proposals())[0];
    expect(done.state).toBe("applied");
    await decide(done, "undo");
    expect(raw()).toBe(RAW);
    // 撤销以后还是那几件，不再提。
    day(23); await reviewTemplates(t.app);
    expect(await waiting()).toEqual([]);
  });
  it("没采纳的，情况没变不再提；后来又连着三件才再提一次", async () => {
    for (const n of ["一", "二", "三"]) await need(n, drop);
    day(22); await reviewTemplates(t.app);
    await decide((await waiting())[0], "reject");
    day(23); await need("四", drop); await reviewTemplates(t.app);
    expect(await waiting()).toEqual([]);
    day(24); await need("五", drop); await need("六", drop); await reviewTemplates(t.app);
    expect(await waiting()).toHaveLength(1);
    expect(await proposals()).toHaveLength(2);
  });
  it("中间有一件照模板走完的就断了；还没走到那一段的不算，设成仅私下的不算", async () => {
    await need("一", drop); await need("二", drop);
    const kept = await need("三");
    await ownerAction(t.app, kept, "code", "done", "写完了", "lin");
    await stopFlow(t.app, kept, "lin");
    await need("四", drop);
    day(22); await reviewTemplates(t.app);
    expect(await waiting()).toEqual([]);
    // 五还没走到视觉验收，看不出来，不打断。
    await need("五", drop); await need("还早"); const hidden = await need("六", drop);
    await run(t.app.db, "update items set visibility='private' where id=?", hidden);
    day(23); await reviewTemplates(t.app);
    expect(await waiting()).toEqual([]);
    await need("七", drop); day(24); await reviewTemplates(t.app);
    expect(await waiting()).toHaveLength(1);
  });
  it("加一段、换人、改关卡也一样；名字相近的算同一段，交给的人不一样时先写事项主人", async () => {
    await need("一", { op: "add", name: "文案校对", by: { person: "wang" }, after: "code" }); await need("二", { op: "add", name: "校对文案", by: { person: "lin" }, after: "code" }); await need("三", { op: "add", name: "校对一遍文案", by: { person: "wang" }, after: "code" });
    day(22); await reviewTemplates(t.app);
    const [p] = await waiting();
    expect(p.title).toBe("流程「需求交付」：在「开发」后面加一段「校对一遍文案」");
    const { diff } = await readProposalDetail(t.app, { userId: "lead", runId: null }, { kind: "flow-template", id: p.id });
    expect(diff[1].after).toContain("这一段每件写的名字：校对一遍文案、校对文案、文案校对\n每件交给的人不一样，模板里先写事项主人");
    await decide(p, "adopt");
    expect((await readFlow(t.app, "ship")).stages.map(s => [s.name, s.by, s.needs[0]])).toEqual([["开发", "owner", undefined], ["校对一遍文案", "owner", "code"], ["视觉验收", { person: "wang" }, expect.stringMatching(/^step-/)], ["测试", { person: "wang" }, "look"], ["上线", "wait", "test"]]);
    for (const n of ["四", "五", "六"]) await need(n, { op: "gate", stage: "test", gate: "auto" }, { op: "by", stage: "test", by: { person: "lead" } });
    day(23); await reviewTemplates(t.app);
    // 一份流程一次只提一条，前一条定了再提下一条。
    expect((await waiting()).map(x => x.title)).toEqual(["流程「需求交付」：「测试」换成小周来做"]);
    await decide((await waiting())[0], "adopt");
    day(24); await reviewTemplates(t.app);
    expect((await waiting()).map(x => x.title)).toEqual(["流程「需求交付」：「测试」的关卡改成“轮到就发卡片给小周”"]);
    await decide((await waiting())[0], "adopt");
    expect((await readFlow(t.app, "ship")).stages.find(s => s.id === "test")).toMatchObject({ by: { person: "lead" }, gate: "auto" });
  });
  it("等着定的时候流程改过了：照旧原文的收回来，按现在的重新提；别的空间的人定不了，通用的给实例主人", async () => {
    for (const n of ["一", "二", "三"]) await need(n, drop);
    day(22); await reviewTemplates(t.app);
    const [old] = await waiting();
    await expect(decide(old, "adopt", "lin")).rejects.toThrow();
    await saveFlow(t.app, RAW.replace("name: 上线", "name: 发布"), "lead");
    await expect(decide(old, "adopt")).rejects.toThrow("这份流程后来又改过");
    day(23); await reviewTemplates(t.app);
    expect(await waiting()).toHaveLength(1); expect((await waiting())[0].id).not.toBe(old.id);
    await decide((await waiting())[0], "adopt");
    expect(await names()).toEqual(["开发", "测试", "发布"]);
    await saveFlow(t.app, RAW.replace("space: team\n", ""), "owner");
    day(24); for (const n of ["四", "五", "六"]) await need(n, drop);
    await reviewTemplates(t.app);
    expect((await waiting()).map(p => [JSON.parse(p.origin).userId, JSON.parse(p.to_scope)])).toEqual([["owner", { level: "library" }]]);
    await expect(decide((await waiting())[0], "adopt", "lead")).rejects.toThrow();
    await decide((await waiting())[0], "adopt", "owner");
    expect(await names()).toEqual(["开发", "测试", "上线"]);
  });
  it("周末和夜里不看，一天只看一遍", async () => {
    for (const n of ["一", "二", "三"]) await need(n, drop);
    day(20); await reviewTemplates(t.app, new Date(Date.UTC(2026, 11, 20, 3)));
    await reviewTemplates(t.app, new Date(Date.UTC(2026, 11, 21, 15)));
    expect(await proposals()).toEqual([]);
  });
  it("差一个字的算两段，字一样、先后不同的算一段", () => {
    expect([alike("前端测试", "后端测试"), alike("文案校对", "校对文案"), alike("安全评审", "评审"), alike("Code review", "review code"), alike("测", "测试")]).toEqual([false, true, true, true, false]);
  });
});

it("效果页签的流程一栏：走过几件、改在哪几处，打不开的只有数", async () => {
  const ids = [await need("一", drop), await need("二", drop), await need("三")];
  await run(t.app.db, "delete from member_capability_overrides where user_id='lead'");
  const [flow] = (await effectsView(t.app, "team", "lead", 28)).flows;
  expect(flow).toMatchObject({ id: "ship", name: "需求交付", places: [{ text: "去掉「视觉验收」", inARow: 2 }] });
  expect(flow.rows.map(r => r.tags)).toEqual([[], ["changed"], ["changed"]]);
  const [mine] = (await effectsView(t.app, "team", "lin", 28)).flows;
  expect(mine.rows.map(r => r.line?.title)).toEqual(["三", "二", "一"]);
  expect(mine.places[0].rows.map(r => r.line?.to)).toEqual([`/items/${ids[1]}`, `/items/${ids[0]}`]);
  expect((await effectsView(t.app, "team", "boss", 28)).flows[0].rows.map(r => r.line)).toEqual([null, null, null]);
});

it("流程页：每段一般几个工作日、停住过几件，都从走完时存下的回顾数；不到五件不给天数", async () => {
  const review = (id: string, days: number, stuck: boolean) => ({ stages: [{ id: "code", name: "开发", state: "done", enteredAt: "2026-12-07T02:00:00.000Z", doneAt: new Date(Date.UTC(2026, 11, 7 + days, 3)).toISOString(), blocks: stuck ? [{ at: "", minutes: 5, waitingOn: null, note: "" }] : [], skipped: false, recorded: false }] });
  const keep = async (n: number, days: number, stuck = false) => run(t.app.db, "insert into item_flow_reviews(item_id,started_at,flow_id,user_id,ended_at,how,review,updated_at) values(?,?,'ship','lin','2026-12-18T02:00:00.000Z','completed',?,'2026-12-18')", await t.item(`第 ${n} 件`), `2026-12-07T0${n}:00:00.000Z`, JSON.stringify(review(String(n), days, stuck)));
  await keep(1, 1); await keep(2, 2, true); await keep(3, 2); await keep(4, 3);
  const times = async (user: string) => (await t.call(user, "GET", "/flows/ship/times")).json();
  expect(await times("lead")).toMatchObject({ flows: 4, few: 5, stages: [{ id: "code", done: 4, days: null, stuck: 1 }, { id: "look", done: 0 }, {}, {}] });
  // 12-07 是周一，过了五天是周六：只数到周五。
  await keep(5, 5);
  expect((await times("lead")).stages[0]).toEqual({ id: "code", name: "开发", done: 5, days: 2, stuck: 1 });
  expect((await t.call("boss", "GET", "/flows/ship/times")).statusCode).toBe(404);
  expect((await one<{ n: number }>(t.app.db, "select count(*) n from item_flow_reviews"))!.n).toBe(5);
});
