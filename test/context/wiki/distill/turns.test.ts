import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { nominate, scheduleDistill, scheduleScout } from "../../../../src/context/wiki/distill.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

/** 现在没有 AI 可用的账号；没有自己的登录、花别人额度的账号；一个账号能同时写几页。 */
const { spent, borrows, takes } = vi.hoisted(() => ({ spent: new Set<string>(), borrows: new Map<string, string>(), takes: { pages: 4 } }));
vi.mock("../../../../src/kernel/agent/run/profiles.ts", async load => ({
  ...await load<typeof import("../../../../src/kernel/agent/run/profiles.ts")>(),
  startingAccount: (_app: App, _role: string, userId: string) => spent.has(userId) ? { problem: "额度用完" } : { payer: borrows.get(userId) ?? userId, pages: takes.pages },
}));

let app: App;
const DAY = 86400_000;
const waiting = async (userId: string, about: string, kind: "experience" | "method" = "experience") => {
  const runId = (await createRun(app, { kind: "ask", userId, spaceId: personalSpaceId(userId), title: "项目 A 验收" })).id;
  for (const n of ["一", "二", "三"]) await nominate(app, { userId, runId, origin: "run", kind, conclusion: `${about}的第${n}步`, refs: [`run:${runId}`] });
};
/** 一个空间里等着写的页面提名；`asked`：近来有人问到，排在没人问的前面。 */
const pages = async (space: string, userId: string, n: number, asked = false) => {
  await writePage(app, space, "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
  const runId = (await createRun(app, { kind: "ask", userId, spaceId: space, title: "售后规则" })).id;
  for (let i = 0; i < n; i++) await nominate(app, { userId, space, runId, origin: asked ? "sweep" : "run", kind: "knowledge", topic: String(i), conclusion: `${space} 的第${i + 1}条售后规则`, refs: [`run:${runId}`] });
};
const start = async (at = Date.now()) => (await scheduleDistill(app, at)).filter(r => r.kind === "distill").map(r => r.spaceId);
/** 在写的几批都写完：不带空间就是全部。返回这几批。 */
const finish = async (space?: string) => seqMap(await all<{ id: string; user_id: string }>(app.db, "select id, user_id from runs where kind = 'distill' and status = 'queued' and space_id = coalesce(?, space_id)", space ?? null), async r => {
  await run(app.db, "update distill_nominations set status = 'written' where batch_run = ?", r.id);
  await run(app.db, "update runs set status = 'done', payer_id = ? where id = ?", borrows.get(r.user_id) ?? r.user_id, r.id);
  return r.id;
});
const [mine, lin, wang] = ["owner", "lin", "wang"].map(personalSpaceId);

beforeEach(async () => {
  app = await testApp();
  for (const id of ["lin", "wang"]) await createUser(app, { id, name: id });
  for (const id of ["owner", "lin", "wang"]) await waiting(id, "先核对验收单");
});
afterEach(() => { spent.clear(); borrows.clear(); takes.pages = 4; app.db.close(); });

it("排在最前的账号没有 AI 可用，轮到下一个能写的，不是整轮都不写", async () => {
  app.config.wiki.distill.writing.parallel = 1;
  spent.add("owner");
  expect(await start()).toEqual([lin]);
  await finish();
  spent.add("wang");
  expect(await start()).toEqual([]);
  spent.clear();
  expect(await start()).toEqual([mine]);
});

it("几个空间可以同时写，一个空间一次只写一批", async () => {
  await waiting("lin", "查付款单的办法", "method");
  app.config.wiki.distill.writing.parallel = 2;
  expect(await start()).toEqual([mine, lin]);
  expect(await start()).toEqual([]);
  await finish(mine);
  expect(await start()).toEqual([wang]);
  await finish();
  expect(await start()).toEqual([lin]);
});

it("一批里还有页面没写完，这个空间不起下一批", async () => {
  await waiting("lin", "查付款单的办法", "method");
  spent.add("owner").add("wang");
  expect(await start()).toEqual([lin]);
  const [parentId] = await finish();
  const page = await createRun(app, { kind: "wiki-write", userId: "lin", spaceId: lin, title: "沉淀：退款说明", parentId });
  expect(await start()).toEqual([]);
  await run(app.db, "update runs set status = 'done' where id = ?", page.id);
  expect(await start()).toEqual([lin]);
});

it("花本人额度的成员：和本人的一起写，算进本人的批数", async () => {
  Object.assign(app.config.wiki.distill.writing, { runsPerDay: 2, parallel: 8 });
  borrows.set("lin", "owner").set("wang", "owner");
  expect(await start()).toEqual([mine, lin]);
  await finish();
  expect(await start()).toEqual([]);
  borrows.delete("wang");
  expect(await start()).toEqual([wang]);
});

it("一个账号手上的页面够写一轮了就不再开，剩得不够了接着开；它的几个空间、花它额度的人都算在一起", async () => {
  Object.assign(app.config.wiki.distill.writing, { parallel: 8, batch: 3 });
  spent.add("wang");
  borrows.set("lin", "owner");
  await run(app.db, "delete from distill_nominations");
  for (const id of ["shop", "depot"]) await createSpace(app, { id, name: id });
  for (const [space, userId] of [["shop", "owner"], ["depot", "owner"], [lin, "lin"]]) await pages(space, userId, 3);
  // 能同时写 4 页：两批共 6 页，第三批先等着。
  expect(await start()).toEqual(["shop", "depot"]);
  const [first] = await finish("shop");
  const page = async (parentId: string) => createRun(app, { kind: "wiki-write", userId: "owner", spaceId: "shop", title: "沉淀：售后说明", parentId });
  await page(first);
  expect(await start()).toEqual([]);
  await finish("depot");
  expect(await start()).toEqual([lin]);
});

it("最早的线索归一个没有 AI 可用的账号，先核查别人的", async () => {
  for (const id of ["project-a", "project-b"]) await createSpace(app, { id, name: id });
  await addMember(app, "project-b", "lin", "reader");
  await run(app.db, "update spaces set owner_id='lin' where id='project-b'");
  for (const [i, space] of ["project-a", "project-b", "project-a", mine].entries())
    await run(app.db, "insert into distill_leads(id,kind,ref_id,space_id,object,created_at) values(?,'finding',?,?,'退款申请',?)", `l${i}`, `f${i}`, space, `2026-01-0${i + 1}T00:00:00.000Z`);
  spent.add("owner");
  const check = async () => (await scheduleScout(app, Date.now(), { only: "distill-scout" })).map(r => [r.spaceId, r.input.leads]);
  expect(await check()).toEqual([["project-b", ["l1"]]]);
  spent.clear();
  expect(await check()).toEqual([["project-a", ["l0", "l2"]], [mine, ["l3"]]]);
});

it("每天的批数按花谁的额度分开算", async () => {
  Object.assign(app.config.wiki.distill.writing, { runsPerDay: 1, parallel: 8 });
  expect(await start()).toEqual([mine, lin, wang]);
  await finish();
  await createUser(app, { id: "zhao", name: "zhao" });
  for (const id of ["lin", "zhao"]) await waiting(id, "再核对付款单");
  expect(await start()).toEqual([personalSpaceId("zhao")]);
  await finish();
  expect(await start(Date.now() + DAY + 60_000)).toEqual([lin]);
});

it("别人的页面问得再多，也不占这个账号的轮次", async () => {
  Object.assign(app.config.wiki.distill.writing, { parallel: 1, batch: 3 });
  await run(app.db, "delete from distill_nominations");
  await pages(lin, "lin", 9, true);
  await pages(wang, "wang", 3);
  const order = [];
  for (let i = 0; i < 4; i++) { order.push(...await start()); await finish(); }
  expect(order).toEqual([lin, wang, lin, lin]);
});

it("几个空间都有页面要写：每次写最常被问的那个，写过就往后排，别的类别照样轮到", async () => {
  Object.assign(app.config.wiki.distill.writing, { parallel: 1, batch: 3 });
  spent.add("lin").add("wang");
  await run(app.db, "delete from distill_nominations");
  await createSpace(app, { id: "shop", name: "示例商城" });
  await pages("shop", "owner", 9, true);
  await pages(mine, "owner", 4);
  await waiting("owner", "先核对验收单");
  const order = [];
  for (let i = 0; i < 5; i++) { order.push(...(await scheduleDistill(app)).map(r => `${r.spaceId} ${r.input.group}`)); await finish(); }
  expect(order).toEqual(["shop page", "shop page", `${mine} experience`, "shop page", `${mine} page`]);
});
