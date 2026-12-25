import { seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchLarkMessages, type GroupDispatch } from "../../../../src/adapters/channels/lark/messages/dispatch.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { createRun, listRuns, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import type { ChannelEvent } from "../../../../src/kernel/channels/events.ts";
import { claimMessage, messageClaims, noteVerdict, type VerdictEntry } from "../../../../src/kernel/runs/handling.ts";
import { clearInsightsCache, insights } from "../../../../src/loops/insights/insights.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { shortReminder } from "../../../../src/loops/mentions/handling.ts";
import { setDiscussionForTests } from "../../../../src/loops/rules/context.ts";
import { dispatchRuleEvent, fireAfterWait } from "../../../../src/loops/rules/engine.ts";
import { firstLookChannel } from "../../../../src/kernel/agent/first-look/first-look-channel.ts";
import { deliverFirst, firstLookRun, type FirstLookInput } from "../../../../src/kernel/agent/first-look/first-look.ts";
import { markAddressed, saveRule } from "../../../../src/loops/rules/store.ts";
import { startSituation } from "../../../../src/loops/situations/instances.ts";
import { saveSituation } from "../../../../src/loops/situations/settings.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const chat = { id: "oc_project", name: "项目 A", kind: "group" as const };
const sender = { id: "ou_wang", name: "小王", kind: "user" as const };
const userId = "owner", owner = "ou_me";
const conditions = { field: "message.text", op: "contains", value: "验收" } as const;
const text = "何时验收？";
const answer = { outcome: "answered", by: "probe", text: "周五验收" } as const;
let app: Awaited<ReturnType<typeof testApp>>;
const sends: { kind: string; runId: string }[] = [];

describe.each(["legacy", "shared"] as const)("single 认领，%s 阶梯", ladder => {
beforeEach(async () => {
  app = await testApp();
  app.config.firstLook.ladder = ladder;
  const settings = testLarkConfig(app);
  expect(settings.replyClaim).toBe("single");
  Object.assign(settings, { replyClaim: "single", ownerOpenId: owner });
  setLarkClient({ im: { message: { get: async () => ({ code: 0, data: { items: [{ chat_id: chat.id }] } }) } } } as never);
  setDiscussionForTests(async () => []);
  sends.length = 0;
  vi.spyOn(firstLookChannel(), "send").mockImplementation(async (_, target) => {
    sends.push({ kind: target.kind, runId: target.runId });
    return { messageId: `om_out_${sends.length}`, interactionId: null };
  });
});
afterEach(() => {
  setDiscussionForTests(null);
  setLarkClient(null);
  vi.restoreAllMocks();
  app.db.close();
});

const read = (messageId: string, entry: VerdictEntry) => messageClaims(app, { channel: "lark", messageId, entry, userId });
const watch = () => saveContext(app, { userId, kind: "place", chats: [chat.id], name: chat.name, knobs: { reply: "draft", firstLook: true } });
const rule = (waitMinutes: number) => saveRule(app, {
  name: "验收时间", description: "查验收时间", enabled: true, trigger: { event: "message", waitMinutes }, conditions,
  actions: [{ type: "agent", spec: "assistant", task: "查验收时间", reply: "auto", firstLook: true, firstTo: waitMinutes ? "chat" : "dm" }],
});

async function personal(id: string) {
  const at = new Date().toISOString();
  const event: ChannelEvent = { key: `lark:${id}`, kind: "message", via: "capture", chat, sender, at,
    message: { id, type: "text", text, mentionsOwner: true, mentionsBot: false } };
  const judged = new Promise((heard) => { app.events.once("rules-judged", heard); });
  await dispatchLarkMessages(app, { route: "personal", userId, chatId: chat.id, name: chat.name, kind: "group", owner,
    messages: [{ message_id: id, msg_type: "text", content: text, create_time: at, sender: { ...sender, sender_type: "user" }, mentions: [{ id: owner }] }],
    ruleEvents: async () => [event] });
  await judged;
  return event;
}

async function bot(id: string, direct = false) {
  const result: GroupDispatch = { addressed: false, ruled: null };
  await dispatchLarkMessages(app, {
    route: "bot", result, main: true, keeps: true, asksBot: direct, reviewCommand: false, botOpenId: "ou_bot",
    message: { messageId: id, chatId: chat.id, chatType: "group", senderId: sender.id, senderName: sender.name,
      text: "@_user_1 何时完成？", createTime: String(Date.now()), mentionsBot: direct, mentions: direct ? ["ou_bot"] : [owner] },
    who: () => null, groupName: () => chat.name, capture: () => {}, situation: async () => {},
    groupAnswer: async () => false, situationQuestion: async () => false, supervisorTopic: () => undefined,
    answersHumanGroupAsk: () => true, markAddressed, rules: event => dispatchRuleEvent(app, event!),
  });
  await result.ruled;
}

const deliver = (job: Run, outcome: "quiet" | "answered" = "answered") => {
  const input = job.input as unknown as FirstLookInput;
  return deliverFirst(app, job, input, input.messages, { ...answer, outcome });
};

it("原来规则还在等时关注能答，现在批次让开，等待结束只有规则在群里回复一次", async () => {
  await watch();
  const r = await rule(10);
  const e = await personal("om_wait");
  const [batch] = await listRuns(app, { kind: "ask" });
  const ctx = (await toolContextForToken(app, issueToolToken({ userId, runId: batch.id, actor: "agent", tools: null, spaces: null,
    spaceId: "personal", larkChats: [chat.id], larkDraft: true })))!;
  expect((await callTool(ctx, "lark_send", { reply_to: e.message!.id, markdown: "周五验收" })).text).toContain("别的入口");
  expect(await listRuns(app, { kind: "first-look" })).toHaveLength(0);
  await fireAfterWait(app, r.id, e.key, e);
  const [look] = await listRuns(app, { kind: "first-look" });
  expect((await deliver(look)).to).toBe("chat");
  expect(sends).toEqual([{ kind: "reply", runId: look.id }]);
  expect(await read("om_wait", "watch").lease()).toMatchObject({ actor: "rule", status: "done" });
});

it("原来两边的帮你回复能各发一张，机器人先排的关注在采集升级后停下，本人只收规则一张卡", async () => {
  await watch();
  await rule(0);
  const id = "om_card";
  await bot(id);
  const [early] = await listRuns(app, { kind: "first-look" });
  expect(early.input.source).toBe("listen");
  await personal(id);
  const late = (await listRuns(app, { kind: "first-look" })).find(r => r.input.source === "rule")!;
  expect(await firstLookRun({ app, run: early, signal: new AbortController().signal, output: vi.fn(), event: vi.fn() })).toMatchObject({ quiet: true });
  await deliver(late);
  expect((await deliver(early)).to).toBe("none");
  expect(sends).toEqual([{ kind: "dm", runId: late.id }]);
});

it("原来机器人、采集各按自己的记录决定，现在同一行只能升级，已发给本人的卡也不会被迟来的规则抢走", async () => {
  await watch();
  await rule(10);
  const id = "om_both", q = read(id, "mention");
  await bot(id);
  expect((await q.lease())?.actor).toBe("watch");
  await personal(id);
  const held = await q.lease();
  expect(held).toMatchObject({ actor: "rule", status: "waiting" });
  await bot(id);
  expect(await q.lease()).toEqual(held);
  await bot(id, true);
  expect((await q.lease())?.actor).toBe("direct");
  await personal(id);
  expect((await q.lease())?.actor).toBe("direct");
  expect(await all(app.db, "select channel from handled_messages where message_id=? and channel like 'claim:%'", id)).toEqual([{ channel: "claim:lark:owner" }]);
  const next = "om_sent";
  await bot(next);
  const first = (await listRuns(app, { kind: "first-look" })).find(r => (r.input.messages as { id: string }[]).some(m => m.id === next))!;
  const input = first.input as unknown as FirstLookInput;
  await deliverFirst(app, first, input, input.messages.filter(m => m.id === next), answer);
  await personal(next);
  expect(await read(next, "rule").lease()).toMatchObject({ actor: "watch", status: "done" });
  expect(sends).toHaveLength(1);
});

it("原来帮你回复静默后关注仍按旧记录让位，现在未开跑的批次接手，一条认领只计一次交接", async () => {
  await watch();
  await rule(0);
  const id = "om_quiet";
  await personal(id);
  const [look] = await listRuns(app, { kind: "first-look" });
  await deliver(look, "quiet");
  expect((await read(id, "watch").lease())?.actor).toBe("watch");
  await read(id, "watch").release();
  expect((await read(id, "mention").lease())?.actor).toBe("mention");
  expect(sends).toHaveLength(0);
  await claimMessage(app, userId, "om_old", { direct: true });
  await run(app.db, "update handled_messages set at=? where message_id='om_old'", new Date(Date.now() - 8 * 86400_000).toISOString());
  await noteVerdict(app, { event: id, actor: "watch", stage: "stay_quiet", verdict: "quiet" });
  const section = async (user: string) => (await insights(app, user, {}, { sections: ["yield"] })).sections[0];
  expect(await section(userId)).toMatchObject({ claims7d: 1, handoffs7d: 1, verdicts7d: { rule: { quiet: 1 }, watch: { quiet: 1 } } });
  const member = await createUser(app, { id: "member", name: "小林" });
  const other = await createRun(app, { userId: member.id, kind: "ask", title: "项目 A" });
  await noteVerdict(app, { event: id, actor: "watch", stage: "stay_quiet", verdict: "quiet", runId: other.id });
  expect((await section(member.id)).claims7d).toBeUndefined();
  testLarkConfig(app).replyClaim = "legacy";
  clearInsightsCache(app);
  expect((await section(userId)).claims7d).toBeUndefined();
});

it("随机组合四个入口的资格、结论和发送顺序，群回复、私聊卡、提醒最多来自一个入口", async () => {
  const { context } = await saveSituation(app, userId, { name: "项目 A", note: "确认验收", rule: { judge: "code", conditions } });
  const { instance } = await startSituation(app, userId, context.id, text);
  const actors = ["rule", "situation", "watch", "mention"] as const;
  const jobs = await seqMap(actors, (actor) => createRun(app, { userId, kind: actor === "mention" ? "mention" : "first-look", title: actor }));
  let seed = 1234567;
  const draw = (n: number) => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) >>> 8) % n;
  const seen = new Set<string>();
  for (let i = 0; i < 128; i++) {
    const id = `om_trial_${i}`;
    const choices = actors.map(() => draw(4)); // 不符合、静默、回复、只给本人
    const candidate = { waitMs: 0, waiting: !!draw(2) };
    await claimMessage(app, userId, id, { rule: choices[0] ? candidate : undefined, situation: choices[1] ? candidate : undefined,
      watchMs: choices[2] ? 30_000 : null, mention: !!choices[3] });
    const winners = new Set<string>();
    const message = { id, sender: sender.name, text, at: new Date().toISOString() };
    async function act(n: number) {
      const entry = actors[n], choice = choices[n];
      if (!choice) return;
      if (choice === 1) { await read(id, entry).release(); return; }
      if (entry === "mention") {
        const sent = await shortReminder(app, { channel: "lark", chatKind: chat.kind, chatName: chat.name },
          [{ ...message, senderId: sender.id, atMs: Date.now(), topicId: null, ref: null, quoted: null, sourceId: null }], jobs[n].id);
        if (sent) winners.add(entry);
        return;
      }
      const input: FirstLookInput = { userId, source: entry === "watch" ? "listen" : entry, chat, brief: "", messages: [message],
        direct: true, to: choice === 2 ? "chat" : "dm", probes: [],
        ...(entry === "situation" && { situation: { instanceId: instance.id, contextId: context.id, name: context.name, event: {}, text } }) };
      const before = sends.length;
      await deliverFirst(app, jobs[n], input, [message], answer);
      if (sends.length > before) winners.add(entry);
    }
    // 静默按优先级交回，其他入口的运行也可能先拿到发送机会，随后再被唤醒。
    const order = [0, 1, 2, 3];
    for (let k = 3; k > 0; k--) {
      const j = draw(k + 1);
      [order[k], order[j]] = [order[j], order[k]];
    }
    for (const n of order) if (choices[n] > 1) await act(n);
    for (let n = 0; n < 4; n++) if (!winners.has(actors[n])) await act(n);
    expect(winners.size, JSON.stringify({ choices, order })).toBeLessThanOrEqual(1);
    const first = choices.findIndex(c => c > 1);
    expect([...winners]).toEqual(first < 0 ? [] : [actors[first]]);
    for (const entry of winners) seen.add(entry);
  }
  expect(seen.size).toBe(4);
  expect(new Set(sends.map(s => s.kind))).toEqual(new Set(["reply", "dm"]));
}, 20_000);
});
