import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";
import { injectSteering, takeSteering } from "../../../src/loops/chat/steer.ts";
import { threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { setupLarkBot } from "../../../src/adapters/channels/lark/bot/lark-bot.ts";
import { setLarkCliForTests } from "../../../src/adapters/channels/lark/lark-cli.ts";
import { setOwnerInChatForTests } from "../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { captureChatNow } from "../../../src/adapters/channels/lark/lark-personal.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { handlingOf } from "../../../src/kernel/runs/handling.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { addressed } from "../../../src/loops/rules/store.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { claimSituationQuestion } from "../../../src/loops/situations/chat.ts";
import { listSituations } from "../../../src/loops/situations/instances.ts";
import { saveSituation, situationRuleId } from "../../../src/loops/situations/settings.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";

vi.mock("../../../src/kernel/channels/common.ts", async importOriginal => ({
  ...await importOriginal<typeof import("../../../src/kernel/channels/common.ts")>(),
  answerFromChannel: async (...args: Parameters<typeof receive>) => {
    await receive(args[0], args[1]);
    return null;
  },
}));

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  setLarkClient(null);
  setLarkCliForTests(null);
  vi.useRealTimers();
  for (const app of apps.splice(0)) app.db.close();
});

const chat = { id: "oc_project", name: "项目 A", kind: "group" } as const;
const signal = (id: string, text = "项目 A 的进展", kind: "owner" | "user" = "user"): RuleEvent => ({
  key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "test", chat,
  sender: { id: kind === "owner" ? "ou_owner" : "ou_member", kind, name: "小王" },
  message: { id, text, type: "text", mentionsBot: false, mentionsOwner: false },
});

async function setup(knobs: { batchMinutes?: number; claimChat?: boolean; probes?: string[]; perDay?: number } = {}) {
  const app = await testApp();
  apps.push(app);
  testLarkConfig(app).appId = "cli_bot";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  app.config.sessions.mergeMs = 0;
  Object.assign(testLarkConfig(app).capture, { attachments: false, docs: false });
  testLarkConfig(app).capture.backfill.days = 0;
  const { context: c } = await saveSituation(app, "owner", {
    name: "项目 A 跟进", note: "核对进展", knobs: { instanceKey: "chat", batchMinutes: 0, ...knobs },
    rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "项目 A" } },
  });
  await dispatchRuleEvent(app, signal("om_start"));
  const [i] = await listSituations(app, "owner", { contextId: c.id });
  const turns = () => all<{ id: string; status: string; not_before: string | null }>(app.db,
    "select id,status,not_before from runs where lane=? and kind='ask' order by rowid", i.conversationId);
  const first = (await turns())[0].id;
  await run(app.db, "update runs set status='done' where id=?", first);
  return { app, c, i, first, turns };
}

async function mentionFixture(app: Awaited<ReturnType<typeof testApp>>, messageId: string, opts: { member?: boolean; fromApp?: boolean; sameName?: boolean } = {}) {
  const sender = opts.fromApp ? "cli_other" : opts.member ? "ou_member" : "ou_guest";
  const senderType = opts.fromApp ? "app" : "user";
  const text = "项目 A 的进展怎么样？";
  const mentioned = opts.sameName ? "ou_other_in_bot" : "ou_bot";
  const time = String(Date.now() - 100);
  const request = async ({ url }: { url: string }) => url.endsWith("/bot/v3/info")
    ? { bot: { open_id: "ou_bot", app_name: "助手" } }
    : url.endsWith(`/${messageId}`) ? { data: { items: [{ message_id: messageId, chat_id: chat.id, sender: { id: sender, sender_type: senderType }, mentions: [{ id: mentioned, name: "助手" }] }] } }
    : { code: 0, data: {} };
  const client: any = new Proxy(() => {}, { get: (_t, key) => key === "then" ? undefined : key === "request" ? request : client, apply: () => Promise.resolve({ code: 0, data: {} }) });
  const bot = await setupLarkBot(app, "main", client);
  setLarkCliForTests(async args => {
    if (args[0] === "auth") return { data: { identities: { user: { openId: "ou_capture_owner" } } } };
    if (args.includes("+chat-messages-list")) return { data: { messages: [{
      message_id: messageId, chat_id: chat.id, msg_type: "text", content: `@助手 ${text}`, create_time: time,
      sender: { id: opts.fromApp ? sender : `ou_capture_${sender}`, name: "小王", sender_type: senderType },
      mentions: [{ id: "ou_mention_in_capture", name: "助手" }],
    }] } };
    return { data: {} };
  });
  return {
    async capture(ruleId: string) {
      expect(await captureChatNow(app, chat.id, chat.name)).toBe(1);
      await vi.waitFor(async () => expect(await one(app.db, "select 1 from rule_firings where rule_id=? and event_key=?", ruleId, `lark:${messageId}`)).toBeTruthy());
    },
    async bot() {
      await bot.message({ sender: { sender_type: senderType, sender_id: { open_id: sender } }, message: {
        message_id: messageId, chat_id: chat.id, chat_type: "group", message_type: "text", create_time: time,
        content: JSON.stringify({ text: `@_user_1 ${text}` }), mentions: [{ key: "@_user_1", name: "助手", id: { open_id: mentioned } }],
      } });
      await bot.settled();
    },
  };
}

describe("持续跟进的规则信号让给当场回答", () => {
  it.each([
    ["成员，采集先到", false, "member", true],
    ["成员，机器人先到", false, "member", false],
    ["访客模式，采集先到", false, "guest", true],
    ["接管提问，采集先到", true, "guest", true],
    ["接管提问，机器人先到", true, "guest", false],
  ] as const)("%s", async (_label, claimChat, sender, captureFirst) => {
    const { app, c, i, turns } = await setup({ claimChat });
    if (sender === "member") {
      await createUser(app, { id: "member", name: "小王" });
      await linkIdentity(app, "member", "lark", "ou_member");
    } else if (!claimChat) {
      testLarkConfig(app).guests.enabled = true;
      testLarkConfig(app).guests.ownerPresent = "free";
      setOwnerInChatForTests(chat.id, true);
    }
    const id = "om_question";
    const fixture = await mentionFixture(app, id, { member: sender === "member" });
    if (captureFirst) {
      await fixture.capture(situationRuleId(c.id));
      expect(await addressed(app, `lark:${id}`)).toBe(false);
      expect(await turns()).toHaveLength(1);
    }
    await fixture.bot();
    if (!captureFirst) await fixture.capture(situationRuleId(c.id));
    expect(await addressed(app, `lark:${id}`)).toBe(true);
    expect(await handlingOf(app, id)).toContainEqual(expect.objectContaining({ actor: "rule", decision: "yielded", reason: expect.stringContaining("让给当场回答") }));
    expect(await one(app.db, "select instance_id from situation_seen where context_id=? and key=?", c.id, `lark:${id}`)).toEqual({ instance_id: claimChat ? i.id : null });
    expect(await turns()).toHaveLength(claimChat ? 2 : 1);
    const received = (await threadMessages(app, i.conversationId)).slice(1);
    if (claimChat) {
      expect(received).toEqual([expect.objectContaining({ meta: expect.objectContaining({ situationQuestion: expect.objectContaining({ messageId: id }) }) })]);
    } else {
      expect(received).toEqual([]);
      expect(await all(app.db, "select id from messages where json_extract(meta,'$.externalId')=?", id)).toHaveLength(1);
    }
  });

  it.each([
    ["访客关闭", false, false, false],
    ["应用发的 @", true, true, false],
    ["@ 同名的人", true, false, true],
  ] as const)("仍作为信号：%s", async (_label, guests, fromApp, sameName) => {
    const { app, c, i, turns } = await setup();
    testLarkConfig(app).guests.enabled = guests;
    const id = "om_not_answered";
    const fixture = await mentionFixture(app, id, { fromApp, sameName });
    await fixture.capture(situationRuleId(c.id));
    expect(await turns()).toHaveLength(2);
    expect(await threadMessages(app, i.conversationId)).toContainEqual(expect.objectContaining({ meta: expect.objectContaining({ situationEvent: `lark:${id}` }) }));
    expect((await handlingOf(app, id)).some(h => h.decision === "yielded")).toBe(false);
  });
});

describe("持续跟进的下一轮", () => {
  it("运行时连续信号只攒成一个固定窗口；本人和提问仍可单独并入正在跑的一轮", async () => {
    const { app, i, first, turns } = await setup({ batchMinutes: 5, claimChat: true });
    await run(app.db, "update runs set status='running' where id=?", first);
    const at = Date.now();
    const blocked = vi.fn(async () => "injected" as const);
    for (let n = 0; n < 5; n++) {
      vi.setSystemTime(at + n * 1000);
      await dispatchRuleEvent(app, signal(`om_burst_${n}`, `项目 A 例行消息 ${n}`));
      expect(await injectSteering(app, first, blocked)).toBe(false);
      expect(await takeSteering(app, first)).toBeNull();
    }
    expect(blocked).not.toHaveBeenCalled();
    const [active, waiting] = await turns();
    expect(await turns()).toEqual([expect.objectContaining({ id: first, status: "running" }), expect.objectContaining({ status: "queued" })]);
    expect(Date.parse(waiting.not_before!)).toBe(at + 120_000);
    const ids = (await getRun(app, waiting.id)).input.messageIds;
    expect(ids).toHaveLength(5);
    expect((await getRun(app, active.id)).output.steered).toBeUndefined();

    await dispatchRuleEvent(app, signal("om_owner_note", "项目 A 本人补充", "owner"));
    expect(Date.parse((await turns())[1].not_before!)).toBe(Date.now());
    const ownerText = await takeSteering(app, first);
    expect(ownerText).toContain("本人补充");
    expect(ownerText).not.toContain("例行消息");
    expect(await claimSituationQuestion(app, { chatId: chat.id, messageId: "om_ask", senderId: "ou_member", senderName: "小王", userId: "member", text: "进展如何？", bot: "main" })).toBe(true);
    expect(await injectSteering(app, first, async text => {
      expect(text).toContain("进展如何？");
      expect(text).not.toContain("例行消息");
      return "injected";
    })).toBe(true);
    expect((await turns()).map(r => r.status)).toEqual(["running", "queued"]);
    expect((await getRun(app, waiting.id)).input.messageIds).toEqual(ids);
    expect((await getRun(app, waiting.id)).output.steeredInto).toBeUndefined();
  });

  it("例行信号照关注的批次算每天上限和预筛；开始、本人和提问不受限，提问那一轮有人在等", async () => {
    const { app, i, turns } = await setup({ claimChat: true, perDay: 1 });
    const waiting = async () => seqMap((await turns()).filter(r => r.status === "queued"), r => getRun(app, r.id));
    await dispatchRuleEvent(app, signal("om_routine", "项目 A 例行消息"));
    await dispatchRuleEvent(app, signal("om_owner", "项目 A 本人补充", "owner"));
    // Nobody waits on these turns (runs.ts: background work).
    expect((await waiting()).length).toBeGreaterThan(0);
    expect((await waiting()).every(r => r.input.answer === undefined)).toBe(true);
    expect(await claimSituationQuestion(app, { chatId: chat.id, messageId: "om_ask", senderId: "ou_member", senderName: "小王", userId: null, text: "进展如何？", bot: "main" })).toBe(true);
    const messages = await threadMessages(app, i.conversationId);
    const meta = (event: string) => messages.find(m => m.meta.situationEvent === event)!.meta;
    expect(meta("lark:om_start")).toMatchObject({ situationStart: true, addressed: true });
    expect(meta("lark:om_routine")).toMatchObject({ situationRoutine: true });
    expect(meta("lark:om_routine").addressed).toBeUndefined();
    expect(meta("lark:om_owner")).toMatchObject({ attended: true, addressed: true });
    const question = messages.find(m => m.meta.situationQuestion)!;
    expect(question.meta.addressed).toBe(true);
    // The start's turn is done: one batch today, the 关注's limit. A routine signal alone waits for tomorrow;
    // a batch with the owner's words or a question goes on.
    const { prefilterBatch } = await import("../../../src/adapters/channels/lark/messages/lark-watch.ts");
    const routine = messages.filter(m => m.meta.situationEvent === "lark:om_routine");
    expect(await prefilterBatch(app, i.conversationId, routine)).toMatch(/到了这个关注每天的上限（1）/);
    expect(await prefilterBatch(app, i.conversationId, [...routine, question])).toBeNull();
    // Someone asked: the turn that has the question (the waiting one it joined, or its own) is an answer now.
    expect((await waiting()).find(r => (r.input.messageIds as string[]).includes(question.id))?.input.answer).toBe(true);
  });

  it("信号不带未命中的预查，保留成功、失败和超时的预查", async () => {
    const { app, i } = await setup({ probes: ["other", "check", "fail", "timeout"] });
    for (const [name, match, code] of [
      ["other", "不匹配", "console.log('unused')"],
      ["check", "需要预查", "console.log('查到演练状态')"],
      ["fail", "需要预查", "console.error('查询失败'); process.exit(1)"],
      ["timeout", "需要预查", "setTimeout(() => {}, 5000)"],
    ]) await saveProbe(app, { name, description: `${name} 的说明`, match, runtime: "node", code, timeoutSec: 1 }, "owner");
    await dispatchRuleEvent(app, signal("om_no_probe", "项目 A 普通消息"));
    await dispatchRuleEvent(app, signal("om_probes", "项目 A 需要预查"));
    const [, plain, checked] = await threadMessages(app, i.conversationId);
    expect(plain.text).not.toContain("预查结果");
    expect(checked.text).not.toContain("other 的说明");
    expect(checked.text).not.toContain("消息不匹配它的条件");
    for (const output of ["查到演练状态", "预查「fail」（fail 的说明）：失败", "预查「timeout」（timeout 的说明）：超时"]) expect(checked.text).toContain(output);
  });
});
