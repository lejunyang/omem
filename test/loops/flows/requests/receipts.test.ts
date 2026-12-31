import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run, setKv } from "../../../../src/core/db.ts";
import { removeMember } from "../../../../src/core/users.ts";
import { itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { answerAsk, conversationOfRun, getAsk } from "../../../../src/kernel/asks/asks.ts";
import type { ChatAddress, SendMeta } from "../../../../src/kernel/channels/contract.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { ownerAction } from "../../../../src/loops/flows/engine.ts";
import { finishReceipt } from "../../../../src/loops/flows/requests/finish.ts";
import { chooseReceipt, receiptPlan, type Outcome } from "../../../../src/loops/flows/requests/receipts.ts";
import { yaml } from "../team/team-fixture.ts";
import { card, items, pending, propose, requestTurn, setup, submit, teardown, work } from "./request-fixture.ts";

let app: App, disconnect: () => void, joined: boolean, lost: boolean;
let beforeSend: (() => Promise<void>) | undefined;
const sent: { to: ChatAddress; text: string; meta: SendMeta }[] = [];
const chat = "oc_req#thread-one", stage = "accept", review = "request-acceptance", tell = "request-tell";
const connect = () => registerChannel(app, {
  id: "lark", label: "演示", provider: "lark", caps: { topics: true }, maxLength: 2000, direct: () => null,
  inChat: async () => { await beforeSend?.(); return joined; },
  send: async (to: ChatAddress, text: string, meta: SendMeta) => {
    sent.push({ to, text, meta });
    if (lost) throw new Error("没有收到渠道回执");
    return { channel: "lark", chatId: to.chatId, topicId: to.topicId, messageId: "receipt" };
  },
} as never);
beforeEach(async () => {
  app = await setup();
  joined = true;
  beforeSend = undefined;
  lost = false;
  sent.length = 0;
  disconnect = connect();
  await saveFlow(app, yaml("plain", [{ id: stage, name: "业务验收", by: "wait", acceptance: { independent: true } }]), "owner");
});
afterEach(async () => { disconnect(); await teardown(app); });

async function start(target = chat, restrict = true, title = "导出交付") {
  const ctx = await requestTurn(app, "wang", {}, target);
  const conversation = (await conversationOfRun(app, ctx.runId))!;
  await saveTracking(app, "team", "owner", { pmo: { mode: "assist", tickets: false, conversations: restrict ? [conversation] : [] } });
  const r = await propose(app, "wang", { tier: "none", title, another: true }, {}, target);
  expect(r.isError, r.text).toBe(false);
  await submit(app, await card(app));
  await work(app);
  await assign();
  return (await items(app)).find(i => i.title === title)!.id;
}
const assign = () => card(app, review, "wang").then(a => submit(app, a, { reviewer: "lin", version: "交付版本 2，验收清单已确认" }));
const decide = async (choice = 0) => answerAsk(app, (await card(app, review, "lin")).id, { by: "lin", choice });
const plan = (item: string, user = "owner") => receiptPlan(app, user, item, stage);
async function set(item: string, outcome: Outcome, enable = true) {
  const p = await plan(item), a = p.actions.find(x => x.outcome === outcome)!;
  const change = { stage, outcome, enable, base: a.base };
  await chooseReceipt(app, "owner", item, change);
  return change;
}

it("只对明示话题中这一轮已指派的已选结果发一次固定回执。重放、下一件和另一种结果都不能复用", async () => {
  const item = await start();
  expect(await plan(item)).toMatchObject({ chat: "oc_req", topic: "thread-one", reviewer: "lin", actions: [
    { outcome: "passed", counts: { once: 0 } }, { outcome: "failed" },
  ] });
  await expect(plan(item, "wang")).rejects.toThrow();
  const input = await set(item, "passed");
  await expect(chooseReceipt(app, "owner", item, input)).rejects.toThrow("已变化");
  expect((await plan(item)).actions[0].until).toBeTruthy();
  expect((await plan(item)).actions[1].until).toBeUndefined();
  expect(sent).toHaveLength(0);
  const check = await decide();
  expect(sent).toMatchObject([{ to: { chatId: "oc_req", topicId: "thread-one", replyTo: expect.stringMatching(/^om_/) },
    text: "你提的「导出交付」已通过业务验收，上线情况另行确认。", meta: { plain: true, dedupeKey: check.id } }]);
  expect(sent[0].meta.asCaller).toBeUndefined();
  await finishReceipt(app, item, stage, check.id, "passed");
  expect(sent).toHaveLength(1);
  expect((await pending(app, tell))).toHaveLength(0);
  const next = await start(chat, true, "下一项");
  expect((await plan(next)).actions).toMatchObject([{ counts: { once: 1 } }, { counts: { once: 0 } }]);
  expect((await plan(next)).actions[0].until).toBeUndefined();
  await set(next, "passed");
  await decide(1);
  expect(sent).toHaveLength(1);
  const manual = await card(app, tell, "owner");
  await answerAsk(app, manual.id, { choice: 1, by: "owner" });
  const third = await start(chat, true, "第三项");
  expect((await plan(third)).actions[1].counts.declined).toBe(1);
  expect(sent).toHaveLength(1);
});

it("撤销只影响所选动作。旧授权预览不能重开。失败回执也要真正决定后才发", async () => {
  const item = await start();
  const old = await set(item, "passed");
  await set(item, "failed");
  await set(item, "passed", false);
  await expect(chooseReceipt(app, "owner", item, old)).rejects.toThrow("已变化");
  const p = await plan(item);
  expect(p.actions[0].until).toBeUndefined();
  expect(p.actions[1].until).toBeTruthy();
  await decide(1);
  expect(sent).toHaveLength(1);
  expect(sent[0].text).toContain("本次业务验收未通过");
  expect(sent[0].text).not.toContain("交付版本");
});

it.each(["expired", "leave", "replace", "source", "settings", "reassign", "withdraw"] as const)(
  "%s 使单次许可失效，仍只保留一张有效人工确认卡", async change => {
    const item = await start();
    await set(item, "passed");
    if (change === "leave") joined = false;
    if (change === "settings") await setChatSettings(app, "lark", "oc_req", { spaceId: "other" });
    if (change === "replace") { disconnect(); disconnect = connect(); }
    if (change === "source") await run(app.db, "update messages set text=? where role='user'", "原交办已更正");
    if (change === "withdraw") await set(item, "passed", false);
    if (change === "expired") {
      const key = await one<{ key: string; value: string }>(app.db, "select key,value from kv where key like ?", "tracking_receipt:%");
      await setKv(app.db, key!.key, JSON.stringify({ ...JSON.parse(key!.value), until: "2001-01-01T00:00:00.000Z" }));
    }
    if (change === "reassign") {
      await upsertItem(app, item, { detail: "按下一版清单" }, "user");
      await expect(decide()).rejects.toThrow();
      const { advance } = await import("../../../../src/loops/flows/engine.ts");
      await advance(app, item);
      await assign();
    }
    await decide();
    expect(await pending(app, tell)).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });

it("没有明确的话题、只允许整群或跨用户时不提供提前发送", async () => {
  const item = await start("oc_req");
  await expect(plan(item)).rejects.toThrow();
  await decide();
  const other = await start(chat, false, "未限定会话");
  await expect(plan(other)).rejects.toThrow();
  expect(sent).toHaveLength(0);
});

it("核实时退回逐条确认只留一张卡，不发消息。之后手动送达有单独回执", async () => {
  const item = await start();
  await set(item, "passed");
  let calls = 0, revoked = false;
  beforeSend = async () => {
    calls++;
    const p = await plan(item);
    expect(p.actions).toMatchObject([{ outcome: "passed", state: "reserved" }]);
    await set(item, "passed", false);
    revoked = true;
  };
  await decide();
  expect(revoked).toBe(true);
  expect(calls).toBe(1);
  expect(sent).toHaveLength(0);
  const manual = await card(app, tell, "owner");
  await answerAsk(app, manual.id, { choice: 0, by: "owner" });
  expect(sent).toHaveLength(1);
  expect((await plan(item)).actions).toMatchObject([{ state: "sent", counts: { manual: 1, once: 0 } }]);
  expect((await getAsk(app, manual.id)).result).toBe("告诉他了");
});

it("原话题未返回送达凭据时记录未知，重复回调不会重发，也不再发确认卡", async () => {
  const item = await start();
  await set(item, "passed");
  lost = true;
  const receipt = await decide();
  await finishReceipt(app, item, stage, receipt.id, "passed");
  expect(sent).toHaveLength(1);
  expect(await pending(app, tell)).toHaveLength(0);
  const events = await itemEvents(app, item);
  expect(events.filter(e => e.kind === "request-receipt")).toMatchObject([{ text: expect.stringContaining("待核实") }]);
  expect((await plan(item)).actions).toMatchObject([{ state: "unknown", counts: { unknown: 1, once: 0 } }]);
  const records = await all<{ action: string; detail: string }>(app.db, "select action,detail from audit_events where target=? and action like ? order by id", item, "tracking.receipt%");
  expect(records.map(r => r.action)).toEqual(["tracking.receipt.choice", "tracking.receipt"]);
  expect(JSON.stringify(records)).not.toContain("导出交付");
});

it("停用、换版和撤掉验收人都不能沿用预授权。失去来源不补发", async () => {
  const item = await start();
  await set(item, "passed");
  await removeMember(app, "team", "lin");
  await expect(decide()).rejects.toThrow();
  await expect(plan(item)).rejects.toThrow();
  await saveTracking(app, "team", "owner", { pmo: { mode: "off" } });
  expect(await pending(app, tell)).toHaveLength(0);
  expect(sent).toHaveLength(0);
});

it("重开后同一人验同一个版本也需重新决定", async () => {
  const item = await start();
  await set(item, "passed");
  await decide(1);
  await answerAsk(app, (await card(app, tell, "owner")).id, { choice: 1, by: "owner" });
  await ownerAction(app, item, stage, "reopen", "重新验收", "wang");
  await assign();
  expect((await plan(item)).actions[0].until).toBeUndefined();
  await decide();
  expect(await pending(app, tell)).toHaveLength(1);
  expect(sent).toHaveLength(0);
});
