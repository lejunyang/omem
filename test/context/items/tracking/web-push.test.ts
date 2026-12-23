import { expect, it } from "vitest";
import { afterText, doneText, pushText, type Push, type SentPost } from "../../../../web/src/modules/tracking/lib/push.ts";

const push = (more: Partial<Push> = {}): Push => ({ status: { on: false, days: ["mon", "thu"], at: "10:00" }, change: { on: false, signals: [] }, nudge: { on: false, signals: [] }, confirm: "owner", ...more });
const post = (more: Partial<SentPost> = {}): SentPost => ({ id: "p", kind: "nudge", chat: "需求群", who: "小林", text: "在吗", state: "sent", reason: null, at: "2026-12-21T02:00:00Z", by: "主人", direct: false, edited: false, reply: null, disliked: false, recalled: false, stuck: null, ...more });

it("一次修改说清打开了哪种、勾了哪些提醒、几点发、换谁确认", () => {
  const name = (key: string) => ({ "team:a": "停太久", "demo:late": "延期" })[key] ?? key;
  expect(pushText(push(), push({ status: { on: true, days: ["tue", "mon"], at: "11:00" }, nudge: { on: true, signals: ["team:a"] } }), name)).toBe("推送：打开整体状态，打开推进，整体状态周一、周二 11:00 发，“停太久”在需求群里找人");
  expect(pushText(push({ change: { on: true, signals: ["demo:late"] } }), push({ confirm: "managers" }), name)).toBe("推送：关掉重要变化，“延期”不再发到推送群，交给空间管理者确认");
});
it("发过的一条：谁定的、发没发、后来怎么样", () => {
  expect([doneText(post()), afterText(post())]).toEqual(["主人看过，发了", "还没有人回应"]);
  expect([doneText(post({ edited: true })), afterText(post({ reply: "小林", disliked: true }))]).toEqual(["主人改过字，发了", "小林回应了，有人回了负面表情"]);
  expect(doneText(post({ direct: true }))).toBe("直接发的，主人同意过");
  expect([doneText(post({ state: "dropped" })), afterText(post({ state: "dropped" }))]).toEqual(["主人说不发", ""]);
  expect([doneText(post({ state: "lapsed", reason: "当天没处理", by: null })), doneText(post({ state: "failed", reason: "这个群今天已经说过 2 条了" }))]).toEqual(["没发：当天没处理", "主人点了发，没发出去：这个群今天已经说过 2 条了"]);
});
