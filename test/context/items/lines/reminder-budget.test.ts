import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { testApp } from "../../../helpers.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { answerAsk, cancelAsk } from "../../../../src/kernel/asks/asks.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { setSelfAssist } from "../../../../src/kernel/identity/member-assist.ts";
import { upsertItem, type Item } from "../../../../src/context/items/store.ts";
import { askMemberProgress, createProgressAsk } from "../../../../src/context/items/members/member-progress.ts";
import { askPeople, sayInGroup, type Wanted } from "../../../../src/context/items/members/ask-people.ts";
import { askedSoFar, blocked, delivering, lookBack } from "../../../../src/context/items/members/reminder-budget.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { startFlow, flowReminders } from "../../../../src/loops/flows/engine.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";

let app: Awaited<ReturnType<typeof testApp>>, item: Item, stop: () => void;
const sent: string[] = [];
const day = 86_400_000, start = Date.parse("2026-12-10T04:00:00Z");
const at = () => new Date();
const recipient = (userId = "lin", key = "progress"): Wanted => ({
  userId, key, itemId: item.id, title: item.title, question: key, lineId: null, spaceId: item.spaceId, chats: ["group-a"],
  lastProgressAt: item.createdAt, privately: false,
});
const group = (...w: Wanted[]) => askPeople(app, w, { at: at(), runId: null });
const direct = () => askMemberProgress(app, { itemId: item.id, by: "owner", member: "lin", question: "能交付了吗？" });
const count = async () => (await askedSoFar(app, Date.now(), lookBack(app, Date.now()), false)).counts.get("lin") ?? 0;
const flow = async (gate = false) => {
  const stage = { id: "sample", name: "样例", by: gate ? "wait" : { person: "lin" }, ...(gate && { gate: { person: "lin" } }) };
  await saveFlow(app, JSON.stringify({ id: "check", name: "样例核对", stages: [stage] }), "user");
  await startFlow(app, item.id, "check", { actor: "owner", userId: "owner" });
  vi.setSystemTime(start);
};
const stage = () => getStage(app, item.id, "sample");

beforeEach(async () => {
  app = await testApp();
  vi.useFakeTimers({ toFake: ["Date"], now: start - 8 * day });
  app.config.timezone = "Asia/Tokyo";
  app.config.notify.quietStart = 23;
  app.config.notify.quietEnd = 7;
  await createSpace(app, { id: "team", name: "项目 A" });
  for (const [id, name] of [["lin", "小林"], ["wang", "小王"]]) {
    await createUser(app, { id, name });
    await addMember(app, "team", id, "editor");
    await run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,'items.view','space','team','allow',?,'owner')", id, at().toISOString());
  }
  item = await upsertItem(app, undefined, { title: "核对退款样例", userId: "owner", spaceId: "team" }, "user");
  sent.length = 0;
  stop = registerChannel(app, { id: "lark", provider: "lark", label: "机器人", caps: {}, maxLength: 10000, notice: false, direct: () => null,
    send: async (to, text) => { sent.push(text); return { channel: "lark", chatId: to.chatId, messageId: "msg" + sent.length }; },
    groupMention: async (_chat, who) => text => who + " " + text,
  });
});
afterEach(async () => {
  stop();
  vi.useRealTimers();
  await app.events.emit("close");
  app.db.close();
});

it("私聊未答不去群里再问，已答仍等满间隔。另一个人、新的风险独立判断，共用每日上限", async () => {
  vi.setSystemTime(start);
  app.config.work.teamLines.perPersonDay = 2;
  const initial = await direct();
  await group(recipient(), recipient("wang"));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("wang");
  await answerAsk(app, initial.askId, { by: "lin", text: "我还在核对" });
  await group(recipient(), recipient("lin", "signal:delay@1"), recipient("lin", "signal:delay@2"));
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("signal:delay@1");
  expect(sent[1]).not.toContain("signal:delay@2");
  expect(await count()).toBe(2);
  await expect(direct()).rejects.toThrow("今天已经问过");
  vi.setSystemTime(start + day);
  await expect(direct()).rejects.toThrow("原记录");
  await group(recipient("lin", "signal:delay@1"), recipient("lin", "signal:delay@2"));
  expect(sent[2]).toContain("signal:delay@2");
  expect(sent[2]).not.toContain("signal:delay@1");
});

it("流程已提醒普通交付，进展提问和群推进不重复。另一道放行决定走同一人数限额", async () => {
  await flow();
  await flowReminders(app);
  expect((await stage()).control.reminders).toBe(1);
  expect(await count()).toBe(1);
  await group(recipient());
  expect(sent).toEqual([]);
  await expect(direct()).rejects.toThrow("已");
  expect(await blocked(app, [recipient("lin", "stage:approve")], at(), false)).toBeNull();
  app.config.work.teamLines.perPersonDay = 1;
  expect(await blocked(app, [recipient("lin", "stage:approve")], at(), false)).toContain("今天");
});

it("群里已问过，流程不重复记一次，也不抬高下一次间隔", async () => {
  await flow();
  const notices = () => all(app.db, "select id from notifications where link like '%/flow?stage=%' order by id");
  const handoff = await notices();
  await group(recipient());
  expect(sent).toHaveLength(1);
  await flowReminders(app);
  expect((await stage()).control.reminders ?? 0).toBe(0);
  expect(await count()).toBe(1);
  expect(await notices()).toEqual(handoff);
});

it("进展答复不能代替放行。补采后新近收到的答复仍会挡住重复问进展", async () => {
  await flow(true);
  const q = await direct();
  await run(app.db, "update asks set created_at=? where id=?", new Date(start - 61 * day).toISOString(), q.askId);
  await answerAsk(app, q.askId, { by: "lin", text: "有样例了" });
  await group(recipient());
  expect(sent).toEqual([]);
  await flowReminders(app);
  expect((await stage()).control.reminders).toBe(1);
  expect((await stage()).state).toBe("gated");
});

it("收回可见权限后不把原提问升级成没回答，不向负责人报缺席", async () => {
  vi.setSystemTime(start);
  await group(recipient());
  await run(app.db, "update member_capability_overrides set effect='deny' where user_id='lin' and capability='items.view'");
  const { lapseUnanswered } = await import("../../../../src/context/items/members/unanswered.ts");
  vi.setSystemTime(start + 5 * day);
  await lapseUnanswered(app, Date.now());
  const [q] = await all<{ status: string; context: string }>(app.db, "select status,context from asks where user_id='lin'");
  expect(q.status).toBe("cancelled");
  expect(JSON.parse(q.context).lapsedAs).toBeNull();
  expect(await all(app.db, "select id from notifications where title like '%没人回答%'")).toHaveLength(0);
});

it("并发的两个群只发一条。撤回和发送失败不占新名额，不把未送达记成没答", async () => {
  vi.setSystemTime(start);
  const ask = await createProgressAsk(app, item.id, "lin", "到哪了？", { noCard: true, nudge: "team" });
  await cancelAsk(app, ask);
  expect(await count()).toBe(0);
  await expect(delivering(app, "lin", async () => { throw new Error("发送失败"); })).rejects.toThrow("发送失败");
  const once = (chatId: string) => sayInGroup(app, { chatId, mention: s => s }, "到哪了？", [recipient()], { runId: null, at: at() });
  await Promise.all([once("group-a"), once("group-b")]);
  await once("group-c");
  expect(sent).toHaveLength(1);
  expect(await count()).toBe(1);
  expect(await one(app.db, "select 1 from kv where key like 'item-reminder-lock:%'")).toBeUndefined();
});

it("拟好以后进入免打扰、失去事项权限或有一件已问，改过原文的合并消息整条停下", async () => {
  vi.setSystemTime(start);
  const send = () => sayInGroup(app, { chatId: "group-a", mention: s => s }, "两件都给时间好吗",
    [recipient(), recipient("lin", "upstream:v2")], { runId: null, at: at(), post: "post" });
  await setSelfAssist(app, "lin", { quietStart: 12, quietEnd: 14 });
  await expect(send()).rejects.toThrow("不宜");
  await setSelfAssist(app, "lin", { quietStart: 22, quietEnd: 8 });
  await run(app.db, "update member_capability_overrides set effect='deny' where user_id='lin' and capability='items.view'");
  await expect(send()).rejects.toThrow("不宜");
  await run(app.db, "update member_capability_overrides set effect='allow' where user_id='lin' and capability='items.view'");
  await direct();
  await expect(send()).rejects.toThrow("原记录");
  expect(sent).toEqual([]);
});
