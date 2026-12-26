import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { setTierByPerson } from "../../../../src/context/items/tracking/classify.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { run } from "../../../../src/core/db.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { itemFlow } from "../../../../src/loops/flows/store.ts";
import { close, team, yaml } from "./team-fixture.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let t: Awaited<ReturnType<typeof team>>;
const level = (id: string, label: string) => ({ id, label, hint: label, flow: "ours", split: "none" as const, create: [], confirm: "owner" as const, follow: "light" as const });
// 小周写的流程，也是他打开的自动开始；第一段由助手用事项主人的身份跑。
const stages = (note = "把群里说的整理成一页", more: object[] = []) => [
  { id: "draft", name: "整理", note, by: { run: { skill: "tidy" } }, gate: "confirm" },
  { id: "deep", name: "深挖", by: { run: { agent: "researcher" } }, tiers: ["normal"] },
  { id: "check", name: "核对", by: "owner" }, ...more,
];
const write = (note?: string, more?: object[], name = "商城交付") => saveFlow(t.app, yaml("ours", stages(note, more), { space: "team", name }), "lead");
beforeEach(async () => {
  t = await team();
  await write();
  await saveTracking(t.app, "team", "lead", { autoFlow: true, tiers: [level("tweak", "小改动"), level("normal", "常规需求")] });
});
afterEach(() => close(t));

const soon = <T>(check: () => T) => vi.waitFor(check, { timeout: 15_000, interval: 100 });
const asks = async (user: string) => (await listAsks(t.app, { userId: user, status: "pending" })).filter((a) => a.handler === "flow-auto-start");
const said = async (id: string) => (await itemEvents(t.app, id)).map((e) => e.text);
/** 定级；级别是别人定的，不算事项主人点过头。 */
async function graded(title: string, user = "lin") {
  const id = await t.item(title, user);
  await setTierByPerson(t.app, id, "tweak", "lead", "user");
  return id;
}
const started = (id: string) => soon(async () => expect((await itemFlow(t.app, id))?.id).toBe("ours"));
const settled = () => new Promise((r) => setTimeout(r, 2500));

it("流程是他最后改的、或者自动开始是他打开的，直接开始", async () => {
  const author = await graded("小周自己的事", "lead");
  await started(author);
  await saveTracking(t.app, "team", "lead", { autoFlow: null });
  await saveTracking(t.app, "team", "owner", { autoFlow: true });
  const opener = await graded("主人自己的事", "owner");
  await started(opener);
  expect([...await asks("lead"), ...await asks("owner")]).toEqual([]);
});

it("别人的事先问他：写明谁写的、会用他的身份做哪几段；答应以后同一份流程不再问，内容变了再问", async () => {
  const id = await graded("退款改造");
  const ask = await soon(async () => { const [a] = await asks("lin"); expect(a).toBeTruthy(); return a; });
  expect(await itemFlow(t.app, id)).toBeNull();
  expect(await said(id)).toContain("在等小林同意按「商城交付」开始");
  expect((await t.call("lin", "GET", `/items/${id}/flow`)).json().level).toMatchObject({ label: "小改动", waitsFor: "小林" });
  expect(ask.question).toContain("「退款改造」按「商城交付」开始走流程，可以吗？");
  expect(ask.question).toContain("这份流程是小周最后改的。");
  expect(ask.question).toContain("- 「整理」：助手来做，用技能 tidy。把群里说的整理成一页\n- 「深挖」：交给 researcher（只有常规需求才有）");
  expect(ask.question).not.toContain("核对");
  expect(ask.options.map((o) => o.label)).toEqual(["开始，以后这份流程都自动开始", "只这一次", "不用"]);
  expect(ask.ui!.links![0].url).toContain("#/flows?flow=ours");
  await expect(answerAsk(t.app, ask.id, { choice: 0, by: "lead" })).rejects.toThrow();
  await answerAsk(t.app, ask.id, { choice: 0, by: "lin" });
  await started(id);
  await soon(async () => expect((await getAsk(t.app, ask.id)).result).toBe("开始了"));

  await started(await graded("第二件"));
  // 改名字、关卡、加一段人做的，都不用再问。
  await saveFlow(t.app, yaml("ours", [{ ...stages()[0], name: "梳理", gate: "auto" }, stages()[1], { id: "check", name: "核对", by: { person: "wang" } }, { id: "sign", name: "签字", by: { person: "lead" } }], { space: "team", name: "商城交付二" }), "lead");
  await started(await graded("第三件"));
  expect(await asks("lin")).toEqual([]);
  expect((await t.call("lin", "GET", "/flows/agreed")).json()).toEqual([{ id: "ours", name: "商城交付二", current: true }]);

  await write("把群里说的整理成一页，再发给外面的人");
  expect((await t.call("lin", "GET", "/flows/agreed")).json()[0].current).toBe(false);
  const again = await graded("第四件");
  await soon(async () => expect(await asks("lin")).toHaveLength(1));
  expect(await itemFlow(t.app, again)).toBeNull();
});

it("收回以后又会问；只这一次不记着", async () => {
  const first = await graded("第一件");
  await soon(async () => expect(await asks("lin")).toHaveLength(1));
  await answerAsk(t.app, (await asks("lin"))[0].id, { choice: 1, by: "lin" });
  await started(first);
  expect((await t.call("lin", "GET", "/flows/agreed")).json()).toEqual([]);
  await graded("第二件");
  await soon(async () => expect(await asks("lin")).toHaveLength(1));
  await answerAsk(t.app, (await asks("lin"))[0].id, { choice: 0, by: "lin" });
  await soon(async () => expect(await asks("lin")).toEqual([]));
  expect((await t.call("lin", "DELETE", "/flows/agreed/ours")).json()).toEqual([]);
  await graded("第三件");
  await soon(async () => expect(await asks("lin")).toHaveLength(1));
});

it("点“不用”只管这件事，换级别也不再问；别的事照样问", async () => {
  const id = await graded("退款改造");
  await soon(async () => expect(await asks("lin")).toHaveLength(1));
  await answerAsk(t.app, (await asks("lin"))[0].id, { choice: 2, by: "lin" });
  await soon(async () => expect(await said(id)).toContain("小林说这件事不按级别开始流程"));
  await setTierByPerson(t.app, id, "normal", "lead", "user");
  await settled();
  expect([await asks("lin"), await itemFlow(t.app, id)]).toEqual([[], null]);
  await graded("另一件");
  await soon(async () => expect(await asks("lin")).toHaveLength(1));
});

it("同时等着的几件合成一张卡逐个勾，后来又多一件就改原来那张", async () => {
  const [a, b] = [await graded("甲"), await graded("乙")];
  const ask = await soon(async () => { const [x] = await asks("lin"); expect(x?.ui?.fields).toHaveLength(3); return x; });
  expect(ask.options).toEqual([]);
  expect(ask.ui!.fields!.map((f) => f.label).sort()).toEqual(["「乙」按「商城交付」开始", "「甲」按「商城交付」开始", "以后「商城交付」都自动开始"].sort());
  await run(t.app.db, "update asks set created_at='2026-12-01T00:00:00.000Z' where id=?", ask.id);
  const c = await graded("丙");
  await soon(async () => expect((await asks("lin"))[0].ui!.fields).toHaveLength(4));
  expect((await asks("lin")).map((x) => x.id)).toEqual([ask.id]);
  await answerAsk(t.app, ask.id, { value: { [`i_${a}`]: true, [`i_${b}`]: false, [`i_${c}`]: true }, by: "lin" });
  await started(a);
  await started(c);
  await soon(async () => expect((await getAsk(t.app, ask.id)).result).toContain("「乙」：不开始，不再为它问你"));
  expect(await itemFlow(t.app, b)).toBeNull();
  await settled();
  expect(await asks("lin")).toEqual([]);
  expect((await t.call("lin", "GET", "/flows/agreed")).json()).toEqual([]);
});

it("合成的卡上勾了以后都自动开始，记到那份流程上；编号很像的另一份不算", async () => {
  const long = "team-delivery-with-a-rather-long-name-", save = (id: string) => saveFlow(t.app, yaml(id, stages(), { space: "team", name: id }), "lead");
  await save(`${long}a`); await save(`${long}b`);
  await saveTracking(t.app, "team", "lead", { tiers: [{ ...level("tweak", "小改动"), flow: `${long}a` }, { ...level("normal", "常规需求"), flow: `${long}b` }] });
  const [a, b] = [await graded("甲"), await t.item("乙", "lin")];
  await setTierByPerson(t.app, b, "normal", "lead", "user");
  const ask = await soon(async () => { const [x] = await asks("lin"); expect(x?.ui?.fields).toHaveLength(4); return x; });
  const field = ask.ui!.fields!.find((f) => f.label === `以后「${long}a」都自动开始`)!.id;
  await answerAsk(t.app, ask.id, { value: { [`i_${a}`]: true, [`i_${b}`]: true, [field]: true }, by: "lin" });
  await soon(async () => expect([(await itemFlow(t.app, a))?.id, (await itemFlow(t.app, b))?.id]).toEqual([`${long}a`, `${long}b`]));
  expect((await t.call("lin", "GET", "/flows/agreed")).json().map((x: { id: string }) => x.id)).toEqual([`${long}a`]);
});

it("问了以后流程里 AI 的步骤改了：这次答的不算，按新的重新问", async () => {
  const id = await graded("退款改造");
  await soon(async () => expect(await asks("lin")).toHaveLength(1));
  const old = (await asks("lin"))[0].id;
  await write("顺便把他的私聊也整理进来");
  await answerAsk(t.app, old, { choice: 0, by: "lin" });
  await soon(async () => expect((await getAsk(t.app, old)).result).toContain("重新问你"));
  expect([await itemFlow(t.app, id), (await t.call("lin", "GET", "/flows/agreed")).json()]).toEqual([null, []]);
  await soon(async () => expect((await asks("lin"))[0]?.question).toContain("顺便把他的私聊也整理进来"));
});

it("自己点了开始、事项结束了，就不用再答", async () => {
  const [a, b] = [await graded("甲"), await graded("乙")];
  await soon(async () => expect((await asks("lin"))[0]?.ui?.fields).toHaveLength(3));
  const { id } = (await asks("lin"))[0];
  await run(t.app.db, "update asks set created_at='2026-12-01T00:00:00.000Z' where id=?", id);
  expect((await t.call("lin", "POST", `/items/${a}/flow`, { flow: "ours" })).statusCode).toBe(200);
  // 只剩一件，卡片换成三个选项。
  await soon(async () => expect((await asks("lin"))[0].options).toHaveLength(3));
  expect((await asks("lin"))[0].question).toContain("「乙」按「商城交付」");
  await upsertItem(t.app, b, { status: "done" }, "user");
  await soon(async () => expect(await getAsk(t.app, id)).toMatchObject({ status: "cancelled", lapsed: "这几件事已经不用等你同意了" }));
});

it("不管流程的成员也看得到一份流程怎么走，改不了", async () => {
  const r = (await t.call("lin", "GET", "/flows/ours/reading")).json();
  expect(r.stages.map((s: { name: string; carrier: string }) => `${s.name}：${s.carrier}`)).toEqual(["整理：助手来做，用技能 tidy", "深挖：交给 researcher", "核对：事项主人来做"]);
  expect(r.stages[0].gate).toBe("开始前先问事项主人");
  expect((await t.call("boss", "GET", "/flows/ours/reading")).statusCode).toBe(404);
});
