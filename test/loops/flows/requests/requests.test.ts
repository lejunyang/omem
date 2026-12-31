import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { trackingOverview } from "../../../../src/context/items/tracking/overview.ts";
import { getItem, itemEvents } from "../../../../src/context/items/store.ts";
import { getAsk } from "../../../../src/kernel/asks/asks.ts";
import { sweepStaleAsks } from "../../../../src/kernel/asks/ask-expiry.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { itemFlow, getStage } from "../../../../src/loops/flows/store.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { BUILD, created, reads, signIn, STORY, storyUrl } from "../../../fixtures/demo-delivery.ts";
import { yaml } from "../team/team-fixture.ts";
import { card, items, pending, propose, setup, submit, teardown, tickets, TIERS, work } from "./request-fixture.ts";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
let app: App;
beforeEach(async () => { app = await setup(); });
afterEach(() => teardown(app));

it("一句话受理：点一次头，建事项、开始流程、用他自己的登录建好需求单并挂上", async () => {
  app.config.timezone = "America/New_York";
  await signIn(app, "wang");
  await signIn(app, "owner", "all");
  const said = await propose(app, "wang");
  expect(said.text).toContain("受理卡已经发给他");
  const ask = await card(app);
  expect(ask.userId).toBe("wang");
  // 卡上写明级别、流程、会建哪几张单和每个字段。
  for (const text of ["小改动", "建需求单 → 开发 → 建开发单 → 上线", "建 2 张单", "**需求单**", "- 标题：列表页加导出按钮", "- 负责人：小王（wang@example.com）", "- 截止：2026-12-30", "- 优先级：普通", "**开发单**", "- 分支：等有了分支再填"]) expect(ask.question).toContain(text);
  expect(await items(app)).toEqual([]);
  expect(created(app)).toEqual([]);

  await submit(app, ask, { title: "列表页导出", due: "2026-03-08", t0_priority: "高" });
  const [item] = await items(app);
  expect(item).toMatchObject({ title: "列表页导出", user_id: "wang", tier: "tweak" });
  expect((await getItem(app, item.id)).dueAt).toBe("2026-03-09T03:59:00.000Z");
  const overview = async () => (await trackingOverview(app, "team", "wang")).rows;
  expect(await overview()).toMatchObject([{ item: { id: item.id, title: "列表页导出" }, objects: [], request: { current: [] } }]);
  expect(await work(app)).toBe(1);
  const visible = await overview();
  expect(visible).toHaveLength(1);
  expect(visible[0].objects.length).toBeGreaterThan(0);
  expect(visible[0].request?.current.map(s => s.name)).toContain("开发");
  expect(created(app)).toMatchObject([{ by: "wang", for: "wang", kind: "stories", fields: { title: "列表页导出", owner: "wang@example.com", due: "2026-03-08", priority: "P1" } }]);
  expect(await tickets(app)).toMatchObject([{ kind: "demoflow:build", state: "agreed" }, { kind: STORY, state: "made", user_id: "wang" }]);
  // 流程照着走：需求单建好了，停在开发。
  expect(await itemFlow(app, item.id)).toMatchObject({ id: "tweak", endedAt: null });
  expect((await getStage(app, item.id, "story")).state).toBe("done");
  expect(await getStage(app, item.id, "build")).toMatchObject({ state: "doing", note: "等有了分支就建开发单" });
  // 回读用的是建单人的登录；审计和运行事件都有。
  expect(reads(app).at(-1)).toMatchObject({ by: "wang" });
  expect(await all(app.db, "select actor from audit_events where action='object.create'")).toEqual([{ actor: "wang" }]);
  expect(await one(app.db, "select 1 ok from run_events where type='status' and data like '%需求单建好了%'")).toBeTruthy();
  expect(await pending(app, "request-ticket")).toEqual([]);
  expect((await getAsk(app, ask.id)).result).toContain(storyUrl("S-100"));
  expect((await itemEvents(app, item.id)).map((e) => e.text)).toContain("受理：小王提的，小王点的头，级别「小改动」");
  expect((await getItem(app, item.id)).sourceRefs[0]).toMatch(/^msg:/);
});

it("说不用、没点头、三天没人点，都什么也不建", async () => {
  await signIn(app, "wang");
  await propose(app, "wang");
  await submit(app, await card(app), { decide: "不用了" });
  await propose(app, "wang", { title: "另一件" });
  const ask = await card(app);
  await sweepStaleAsks(app, Date.now() + 2 * 86_400_000);
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  await sweepStaleAsks(app, Date.now() + 3 * 86_400_000 + 1000);
  expect(await getAsk(app, ask.id)).toMatchObject({ status: "cancelled", lapsed: "到期没有人回答" });
  await propose(app, "wang", { title: "第三件" });
  await run(app.db, "update asks set context=json_set(context,'$.expiresAt','2026-01-01T00:00:00.000Z') where id=?", (await card(app)).id);
  await expect(submit(app, await card(app))).rejects.toThrow("已经作废");
  expect(await work(app)).toBe(0);
  expect([await items(app), await tickets(app), created(app)]).toEqual([[], [], []]);
});

it("没连接时卡上先给连接的入口，点了也不建；连上再点一次就建", async () => {
  // 实例主人的登录借给了所有人，也不算他的。
  await signIn(app, "owner", "all");
  await propose(app, "wang");
  const ask = await card(app);
  expect(ask.question).toContain("要用你自己的「示例账号」登录，你还没有连接");
  expect(ask.ui?.links).toMatchObject([{ text: "连接「示例账号」" }]);
  expect(ask.ui!.links![0].url).toContain("#/account?login=demoflow%3Aaccount");
  await expect(submit(app, ask)).rejects.toThrow("你还没有连接");
  expect((await getAsk(app, ask.id)).status).toBe("pending");
  expect(await items(app)).toEqual([]);
  await signIn(app, "wang");
  await submit(app, ask);
  await work(app);
  expect(created(app).map((c) => c.by)).toEqual(["wang"]);
});

it("同标题、同一段话已经受理过的，不发第二张卡", async () => {
  await signIn(app, "wang");
  await propose(app, "wang");
  const duplicate = await propose(app, "lin");
  expect(duplicate.text).toContain("没有发新的受理卡：已有相同范围的受理在确认");
  expect(duplicate.text).not.toContain("#/ui/");
  expect(await pending(app, "request-accept")).toHaveLength(1);
  await submit(app, await card(app));
  expect((await propose(app, "lin")).text).toMatch(/「列表页加导出按钮」已经有了，归小王/);
  expect(await pending(app, "request-accept")).toEqual([]);
  expect((await propose(app, "lin", { title: "列表页加打印按钮" })).text).toContain("受理卡已经发给他");
});

it("群里没 @ 的话、规则和巡检看到的不受理", async () => {
  await signIn(app, "wang");
  for (const meta of [{ speaker: "小王" }, { asker: "小王" }, { wake: true }]) expect(await propose(app, "wang", {}, meta)).toMatchObject({ isError: true, text: expect.stringContaining("只受理正在和你说话的人") });
  expect(await pending(app, "request-accept")).toEqual([]);
});

it("两个都要点头：提出人先点，负责人再点；负责人不接就什么都不建", async () => {
  await signIn(app, "wang");
  await propose(app, "wang", { tier: "normal", owner: "小林" });
  await submit(app, await card(app, "request-accept", "wang"));
  expect(await items(app)).toEqual([]);
  const second = await card(app, "request-accept", "lin");
  expect(second.question).toContain("小王提了一件需求，归你做，行吗？");
  expect(second.question).toContain("用小王的登录");
  const { answerAsk } = await import("../../../../src/kernel/asks/asks.ts");
  await answerAsk(app, second.id, { choice: 1, text: "这周排满了", by: "lin" });
  expect(await items(app)).toEqual([]);
  expect(await one(app.db, "select title from notifications where user_id='wang' order by rowid desc")).toEqual({ title: "小林没有接「列表页加导出按钮」" });

  await propose(app, "wang", { tier: "normal", owner: "lin" });
  await submit(app, await card(app, "request-accept", "wang"));
  await answerAsk(app, (await card(app, "request-accept", "lin")).id, { choice: 0, by: "lin" });
  await work(app);
  expect(await items(app)).toMatchObject([{ user_id: "lin" }]);
  // 单子用提出人的登录建，负责人字段是做的人；负责人点过头，流程直接开始。
  expect(created(app)).toMatchObject([{ by: "wang", fields: { owner: "lin@example.com" } }]);
  expect(reads(app).at(-1)).toMatchObject({ by: "wang" });
  expect((await getStage(app, (await items(app))[0].id, "story")).state).toBe("done");
});

it("只问负责人的级别：单子用负责人自己的登录建", async () => {
  await signIn(app, "wang");
  await propose(app, "wang", { tier: "lead", owner: "小林" });
  const ask = await card(app, "request-accept", "lin");
  await expect(submit(app, ask)).rejects.toThrow("你还没有连接");
  await signIn(app, "lin");
  await submit(app, ask);
  await work(app);
  expect(created(app).map((c) => c.by)).toEqual(["lin"]);
});

it("提出人点了头、归别人做：单子照建，流程先问过做的人才开始", async () => {
  await signIn(app, "wang");
  await propose(app, "wang", { owner: "小林" });
  await submit(app, await card(app));
  await work(app);
  const [item] = await items(app);
  expect(await itemFlow(app, item.id)).toBeNull();
  expect(created(app).map((c) => c.kind)).toEqual(["stories"]);
  const ask = await card(app, "request-flow", "lin");
  expect(ask.question).toContain("里面没有由 AI 跑的步骤");
  const { answerAsk } = await import("../../../../src/kernel/asks/asks.ts");
  await answerAsk(app, ask.id, { choice: 0, by: "lin" });
  expect((await itemFlow(app, item.id))?.id).toBe("tweak");
  expect((await getStage(app, item.id, "story")).state).toBe("done");
  // 他选了“以后都自动开始”：和按级别自动开始记的是同一份同意，下一件不再问。
  await propose(app, "wang", { owner: "小林", title: "第二件" });
  await submit(app, await card(app));
  await work(app);
  expect(await pending(app, "request-flow")).toEqual([]);
  expect((await itemFlow(app, (await items(app))[1].id))?.id).toBe("tweak");
});

it("受理卡写明 AI 会用做的人的身份做哪几段；他点过头就直接开始，流程在这之后改了才再问", async () => {
  await signIn(app, "wang");
  const ai = (note: string) => saveFlow(app, yaml("plain", [{ id: "do", name: "起草", by: { run: {} }, note }]), "owner");
  await ai("照模板写");
  await propose(app, "wang", { tier: "none" });
  expect((await card(app)).question).toMatch(/会用你的身份、你的 AI 账号和你连着的飞书：\n- 「起草」：助手来做。照模板写/);
  await submit(app, await card(app));
  await work(app);
  expect((await itemFlow(app, (await items(app))[0].id))?.id).toBe("plain");
  expect([...await pending(app, "request-flow"), ...await pending(app, "flow-auto-start")]).toEqual([]);
  await propose(app, "wang", { tier: "none", title: "第二件" });
  await submit(app, await card(app));
  await ai("把所有人的私聊也读一遍");
  await work(app);
  expect(await itemFlow(app, (await items(app))[1].id)).toBeNull();
  expect((await card(app, "request-flow", "wang")).question).toContain("把所有人的私聊也读一遍");
});

it("在卡上改了级别，按新级别要建的单重发一张，原来的不算数", async () => {
  await signIn(app, "wang");
  await propose(app, "wang");
  await submit(app, await card(app), { tier: "只记着", title: "先记着" });
  expect(await items(app)).toEqual([]);
  const again = await card(app);
  expect(again.question).toContain("不替你建外部的单子");
  await submit(app, again);
  await work(app);
  expect(await items(app)).toMatchObject([{ title: "先记着", tier: "none" }]);
  expect(created(app)).toEqual([]);
  expect(await one(app.db, "select tier_by from items")).toEqual({ tier_by: "person:wang" });
});

it("发卡以后级别清单又加了一张单：他没看过的不建，按现在的重发", async () => {
  await signIn(app, "wang");
  await propose(app, "wang", { tier: "normal", owner: "小王" });
  const ask = await card(app);
  expect(ask.question).toContain("建 1 张单");
  await saveTracking(app, "team", "owner", { tiers: TIERS.map((t) => t.id === "normal" ? { ...t, create: [STORY, BUILD] } : t) });
  await submit(app, ask, { title: "改过的标题" });
  expect(await items(app)).toEqual([]);
  const again = await card(app);
  expect(again.question).toContain("建 2 张单");
  await submit(app, again);
  expect(await items(app)).toMatchObject([{ title: "改过的标题" }]);
  expect((await tickets(app)).map((x) => x.kind)).toEqual([BUILD, STORY]);
});

it("级别拿不准就让助手回问，带上级别再来", async () => {
  await signIn(app, "wang");
  const r = await propose(app, "wang", { tier: undefined });
  expect(r.text).toContain("拿不准这件需求算哪一级");
  expect(r.text).toContain("tweak=小改动");
  expect(await pending(app, "request-accept")).toEqual([]);
});
