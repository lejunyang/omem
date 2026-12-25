import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { setSelfAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { addNotificationSink, listNotifications, markQuiet, notify, releaseLater, type Notification, type NotifyInput } from "../../../../src/kernel/asks/notify.ts";
import { clearInsightsCache, insights } from "../../../../src/loops/insights/insights.ts";

let app: App;
const pushed: Notification[] = [];
addNotificationSink((n) => void pushed.push(n));
beforeEach(async () => { app = await testApp(); app.config.notify.perDay = 2; pushed.length = 0; });
afterEach(() => app.db.close());
const tell = (title: string, x: Partial<NotifyInput> = {}) => notify(app, { userId: "owner", title, ...x });
const sent = () => pushed.map((n) => n.title);

it("到数以后的攒进下一次汇总，汇总写明有几条是因为到数，一条不丢；第二天重新数", async () => {
  await tell("一"); await tell("二");
  expect((await tell("三")).held).toBe(true);
  await tell("不急的", { urgency: "later" });
  expect(sent()).toEqual(["一", "二"]);
  expect(await releaseLater(app, new Date(), { now: true })).toBe(2);
  expect(sent()).toHaveLength(3);
  expect(pushed[2].body).toContain("三");
  expect(pushed[2].body).toContain("其中 1 条是因为当天直接提醒你的已经到上限");
  // 汇总本身不占数；只有一条也说明为什么在汇总里。
  await tell("四");
  await releaseLater(app, new Date(), { now: true });
  expect(pushed[3]).toMatchObject({ title: "这段时间的 1 条进展", body: expect.stringContaining("四") });

  await run(app.db, "update notifications set at = ?", new Date(Date.now() - 86400_000).toISOString());
  expect((await tell("第二天")).held).toBeUndefined();
});

it("要他回答的、紧急的、到点的、他正等着的和改同一张卡的不算也不攒；渠道没推的不占数", async () => {
  const first = await tell("一");
  for (const x of [{ urgency: "urgent" }, { scheduled: true }, { askId: "ask_x" }, { need: "act", ask: "去签字" }, { tone: "warning" }, { waited: true }] satisfies Partial<NotifyInput>[]) await tell("例外", x);
  await markQuiet(app, (await tell("群里已经读过")).id, "已读过");
  await tell("二");
  expect(sent()).toHaveLength(9);
  expect((await tell("三")).held).toBe(true);
  for (const x of [{ urgency: "urgent" }, { scheduled: true }, { askId: "ask_y" }, { waited: true }, { replaces: first.id }] satisfies Partial<NotifyInput>[]) expect((await tell("到数以后的例外", x)).held, JSON.stringify(x)).toBeUndefined();
  // omem 自己出了问题要马上说，不攒。
  expect((await tell("服务卡住了", { tone: "warning", plain: true })).held).toBeUndefined();
});

it("后台运行发的算数，本人在对话里要的结果和有人找他的不算", async () => {
  app.config.notify.perDay = 1;
  await tell("一");
  const from = async (kind: Parameters<typeof createRun>[1]["kind"], input: object, title: string) => {
    const runId = (await createRun(app, { kind, userId: "owner", spaceId: "personal", title, input: input as never })).id;
    const r = await callTool({ app, runId, userId: "owner", spaceId: "personal", spaces: null, tools: null, actor: "agent" }, "notify", { title, body: "结论" });
    expect(r.isError, r.text).toBe(false);
    return (await listNotifications(app, "owner")).find((n) => n.title === title)!;
  };
  expect((await from("item-follow", {}, "跟进看到的")).held).toBe(1);
  expect((await from("agent", { task: "查一下" }, "你让我查的")).held).toBeUndefined();
});

it("0 是不限，没有汇总时点就不攒；每个人各算各的，成员能改自己的", async () => {
  for (const id of ["lin", "wang"]) await createUser(app, { id, name: id });
  await setSelfAssist(app, "lin", { noticesPerDay: 1 });
  await expect(() => setSelfAssist(app, "lin", { noticesPerDay: -1 })).rejects.toThrow();
  const held = (userId: string, n: number) => seqMap(Array.from({ length: n }), async (_, i) => !!(await tell(`${userId}${i}`, { userId })).held);
  expect(await held("lin", 2)).toEqual([false, true]);
  expect(await held("wang", 3)).toEqual([false, false, true]);
  expect(await held("owner", 1)).toEqual([false]);
  await setSelfAssist(app, "lin", { noticesPerDay: 0 });
  expect(await held("lin", 2)).toEqual([false, false]);
  await setSelfAssist(app, "lin", { noticesPerDay: null });
  expect((await one<{ s: string }>(app.db, "select settings s from users where id = 'lin'"))!.s).not.toContain("noticesPerDay");
  app.config.notify.laterTimes = [];
  expect(await held("wang", 2)).toEqual([false, false]);
});

it("数据页看得到每天推了几条、几条进汇总、哪类最多", async () => {
  const follow = (await createRun(app, { kind: "item-follow", userId: "owner", spaceId: "personal", title: "跟进", input: {} })).id;
  await tell("一", { runId: follow }); await tell("二", { runId: follow }); await tell("三", { runId: follow }); await tell("不急的", { urgency: "later" }); await tell("紧急", { urgency: "urgent" }); await tell("只留在网页", { urgency: "silent" });
  await createUser(app, { id: "lin", name: "小林" }); await tell("别人的", { userId: "lin" });
  clearInsightsCache(app);
  const [s] = (await insights(app, "owner", {}, { sections: ["notices"] })).sections;
  expect(Object.fromEntries(s.metrics.map((m) => [m.key, m.value]))).toMatchObject({ "notices:direct": 2, "notices:today": 2, "notices:free": 1, "notices:later": 2, "notices:over": 1 });
  expect(s.metrics.find((m) => m.key === "notices:today")!.note).toContain("每天最多 2 条");
  expect(s.charts[1].points![0]).toMatchObject({ value: 3 });
  await releaseLater(app, new Date(), { now: true });
  clearInsightsCache(app);
  expect((await insights(app, "owner", {}, { sections: ["notices"] })).sections[0].metrics.find((m) => m.key === "notices:later")!.value).toBe(2);
});
