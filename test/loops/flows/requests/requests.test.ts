import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { getItem, itemEvents } from "../../../../src/context/items/store.ts";
import { getAsk } from "../../../../src/kernel/asks/asks.ts";
import { sweepStaleAsks } from "../../../../src/kernel/asks/ask-expiry.ts";
import { itemFlow, getStage } from "../../../../src/loops/flows/store.ts";
import { created, reads, signIn, STORY, storyUrl } from "../../../fixtures/demo-delivery.ts";
import { card, items, pending, propose, setup, submit, teardown, tickets, work } from "./request-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let app: App;
beforeEach(async () => { app = await setup(); });
afterEach(() => teardown(app));

it("一句话受理：点一次头，建事项、开始流程、用他自己的登录建好需求单并挂上", async () => {
  signIn(app, "wang");
  signIn(app, "owner", "all");
  const said = await propose(app, "wang");
  expect(said.text).toContain("受理卡已经发给他");
  const ask = card(app);
  expect(ask.userId).toBe("wang");
  // 卡上写明级别、流程、会建哪几张单和每个字段。
  for (const text of ["小改动", "建需求单 → 开发 → 建开发单 → 上线", "建 2 张单", "**需求单**", "- 标题：列表页加导出按钮", "- 负责人：小王（wang@example.com）", "- 截止：2026-12-30", "- 优先级：普通", "**开发单**", "- 分支：等有了分支再填"]) expect(ask.question).toContain(text);
  expect(items(app)).toEqual([]);
  expect(created(app)).toEqual([]);

  await submit(app, ask, { title: "列表页导出", t0_priority: "高" });
  const [item] = items(app);
  expect(item).toMatchObject({ title: "列表页导出", user_id: "wang", tier: "tweak" });
  expect(await work(app)).toBe(1);
  expect(created(app)).toMatchObject([{ by: "wang", for: "wang", kind: "stories", fields: { title: "列表页导出", owner: "wang@example.com", due: "2026-12-30", priority: "P1" } }]);
  expect(tickets(app)).toMatchObject([{ kind: "demoflow:build", state: "agreed" }, { kind: STORY, state: "made", user_id: "wang" }]);
  // 流程照着走：需求单建好了，停在开发。
  expect(itemFlow(app, item.id)).toMatchObject({ id: "tweak", endedAt: null });
  expect(getStage(app, item.id, "story").state).toBe("done");
  expect(getStage(app, item.id, "build")).toMatchObject({ state: "doing", note: "等有了分支就建开发单" });
  // 回读用的是建单人的登录；审计和运行事件都有。
  expect(reads(app).at(-1)).toMatchObject({ by: "wang" });
  expect(all(app.db, "select actor from audit_events where action='object.create'")).toEqual([{ actor: "wang" }]);
  expect(one(app.db, "select 1 ok from run_events where type='status' and data like '%需求单建好了%'")).toBeTruthy();
  expect(pending(app, "request-ticket")).toEqual([]);
  expect(getAsk(app, ask.id).result).toContain(storyUrl("S-100"));
  expect(itemEvents(app, item.id).map((e) => e.text)).toContain("受理：小王提的，小王点的头，级别「小改动」");
  expect(getItem(app, item.id).sourceRefs[0]).toMatch(/^msg:/);
});

it("说不用、没点头、三天没人点，都什么也不建", async () => {
  signIn(app, "wang");
  await propose(app, "wang");
  await submit(app, card(app), { decide: "不用了" });
  await propose(app, "wang", { title: "另一件" });
  const ask = card(app);
  sweepStaleAsks(app, Date.now() + 2 * 86_400_000);
  expect(getAsk(app, ask.id).status).toBe("pending");
  sweepStaleAsks(app, Date.now() + 3 * 86_400_000 + 1000);
  expect(getAsk(app, ask.id)).toMatchObject({ status: "cancelled", lapsed: "到期没有人回答" });
  await propose(app, "wang", { title: "第三件" });
  run(app.db, "update asks set context=json_set(context,'$.expiresAt','2026-01-01T00:00:00.000Z') where id=?", card(app).id);
  await expect(submit(app, card(app))).rejects.toThrow("已经作废");
  expect(await work(app)).toBe(0);
  expect([items(app), tickets(app), created(app)]).toEqual([[], [], []]);
});

it("没连接时卡上先给连接的入口，点了也不建；连上再点一次就建", async () => {
  // 实例主人的登录借给了所有人，也不算他的。
  signIn(app, "owner", "all");
  await propose(app, "wang");
  const ask = card(app);
  expect(ask.question).toContain("要用你自己的「示例账号」登录，你还没有连接");
  expect(ask.ui?.links).toMatchObject([{ text: "连接「示例账号」" }]);
  expect(ask.ui!.links![0].url).toContain("#/account?login=demoflow%3Aaccount");
  await expect(submit(app, ask)).rejects.toThrow("你还没有连接");
  expect(getAsk(app, ask.id).status).toBe("pending");
  expect(items(app)).toEqual([]);
  signIn(app, "wang");
  await submit(app, ask);
  await work(app);
  expect(created(app).map((c) => c.by)).toEqual(["wang"]);
});

it("同标题、同一段话已经受理过的，不发第二张卡", async () => {
  signIn(app, "wang");
  await propose(app, "wang");
  expect((await propose(app, "lin")).text).toMatch(/没有发新的受理卡：「列表页加导出按钮」的受理卡已经发了，在等小王点/);
  await submit(app, card(app));
  expect((await propose(app, "lin")).text).toMatch(/「列表页加导出按钮」已经有了，归小王/);
  expect(pending(app, "request-accept")).toEqual([]);
  expect((await propose(app, "lin", { title: "列表页加打印按钮" })).text).toContain("受理卡已经发给他");
});

it("群里没 @ 的话、规则和巡检看到的不受理", async () => {
  signIn(app, "wang");
  for (const meta of [{ speaker: "小王" }, { asker: "小王" }, { wake: true }]) expect(await propose(app, "wang", {}, meta)).toMatchObject({ isError: true, text: expect.stringContaining("只受理正在和你说话的人") });
  expect(pending(app, "request-accept")).toEqual([]);
});

it("两个都要点头：提出人先点，负责人再点；负责人不接就什么都不建", async () => {
  signIn(app, "wang");
  await propose(app, "wang", { tier: "normal", owner: "小林" });
  await submit(app, card(app, "request-accept", "wang"));
  expect(items(app)).toEqual([]);
  const second = card(app, "request-accept", "lin");
  expect(second.question).toContain("小王提了一件需求，归你做，行吗？");
  expect(second.question).toContain("用小王的登录");
  const { answerAsk } = await import("../../../../src/kernel/asks/asks.ts");
  await answerAsk(app, second.id, { choice: 1, text: "这周排满了", by: "lin" });
  expect(items(app)).toEqual([]);
  expect(one(app.db, "select title from notifications where user_id='wang' order by rowid desc")).toEqual({ title: "小林没有接「列表页加导出按钮」" });

  await propose(app, "wang", { tier: "normal", owner: "lin" });
  await submit(app, card(app, "request-accept", "wang"));
  await answerAsk(app, card(app, "request-accept", "lin").id, { choice: 0, by: "lin" });
  await work(app);
  expect(items(app)).toMatchObject([{ user_id: "lin" }]);
  // 单子用提出人的登录建，负责人字段是做的人；负责人点过头，流程直接开始。
  expect(created(app)).toMatchObject([{ by: "wang", fields: { owner: "lin@example.com" } }]);
  expect(reads(app).at(-1)).toMatchObject({ by: "wang" });
  expect(getStage(app, items(app)[0].id, "story").state).toBe("done");
});

it("只问负责人的级别：单子用负责人自己的登录建", async () => {
  signIn(app, "wang");
  await propose(app, "wang", { tier: "lead", owner: "小林" });
  const ask = card(app, "request-accept", "lin");
  await expect(submit(app, ask)).rejects.toThrow("你还没有连接");
  signIn(app, "lin");
  await submit(app, ask);
  await work(app);
  expect(created(app).map((c) => c.by)).toEqual(["lin"]);
});

it("提出人点了头、归别人做：单子照建，流程先问过做的人才开始", async () => {
  signIn(app, "wang");
  await propose(app, "wang", { owner: "小林" });
  await submit(app, card(app));
  await work(app);
  const [item] = items(app);
  expect(itemFlow(app, item.id)).toBeNull();
  expect(created(app).map((c) => c.kind)).toEqual(["stories"]);
  const ask = card(app, "request-flow", "lin");
  const { answerAsk } = await import("../../../../src/kernel/asks/asks.ts");
  await answerAsk(app, ask.id, { choice: 0, by: "lin" });
  expect(itemFlow(app, item.id)?.id).toBe("tweak");
  expect(getStage(app, item.id, "story").state).toBe("done");
});

it("在卡上改了级别，按新级别要建的单重发一张，原来的不算数", async () => {
  signIn(app, "wang");
  await propose(app, "wang");
  await submit(app, card(app), { tier: "只记着", title: "先记着" });
  expect(items(app)).toEqual([]);
  const again = card(app);
  expect(again.question).toContain("不替你建外部的单子");
  await submit(app, again);
  await work(app);
  expect(items(app)).toMatchObject([{ title: "先记着", tier: "none" }]);
  expect(created(app)).toEqual([]);
  expect(one(app.db, "select tier_by from items")).toEqual({ tier_by: "person:wang" });
});

it("级别拿不准就让助手回问，带上级别再来", async () => {
  signIn(app, "wang");
  const r = await propose(app, "wang", { tier: undefined });
  expect(r.text).toContain("拿不准这件需求算哪一级");
  expect(r.text).toContain("tweak=小改动");
  expect(pending(app, "request-accept")).toEqual([]);
});
