import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../helpers.ts";
import "../../../src/app/module-code.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { createUser, linkIdentity } from "../../../src/core/users.ts";
import { registerLarkAsks } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { answerAsk, listAsks, showSuggestions } from "../../../src/kernel/asks/asks.ts";
import * as decision from "../../../src/kernel/asks/decision.ts";
import { inQuietHours } from "../../../src/kernel/asks/notify.ts";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { resolveThread, updateThread } from "../../../src/kernel/agent/session/threads.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { guestFollowTurn } from "../../../src/loops/situations/guest/prompt.ts";
import { tickGuests } from "../../../src/loops/situations/guest/stage.ts";
import { guestStage } from "../../../src/loops/situations/guest/state.ts";
import { finishSituation, listSituations } from "../../../src/loops/situations/instances.ts";
import { situationPrompt } from "../../../src/loops/situations/prompt.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";

const chat = { id: "oc_ticket", name: "工单 1001", kind: "group" as const };
const minute = 60_000;
let app: App, contextId: string, clock: number;
const create = vi.fn(async (_: any) => ({ code: 0, data: { message_id: `om_sent_${create.mock.calls.length}`, chat_id: chat.id } }));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T02:00:00Z") });
  clock = Date.now();
  app = await testApp();
  Object.assign(testLarkConfig(app), { enabled: true, appId: "cli_demo", ownerOpenId: "ou_owner" });
  testLarkConfig(app).guests.perHour = 50;
  setLarkClient({ im: { message: { create, reply: create, patch: vi.fn(async () => ({ code: 0 })) } } } as never);
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await createUser(app, { id: "member", name: "小林" });
  await linkIdentity(app, "member", "lark", "ou_member");
  saveAgentSpec(app, { name: "duty", description: "答疑助手", prompt: "回答值班问题。", tools: ["search"], space: "team", guest: { perDay: 50 } }, "user");
  contextId = (await saveSituation(app, "owner", {
    name: "值班", note: "跟着工单走", spaceId: "team",
    rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "失败" } } as never,
    knobs: { instanceKey: "chat", reply: "auto", guest: { spec: "duty" } },
  })).context.id;
});
afterEach(() => { vi.restoreAllMocks(); create.mockClear(); setLarkClient(null); vi.useRealTimers(); app.db.close(); });

const at = (m: number) => { vi.setSystemTime(clock + m * minute); return new Date().toISOString(); };
let n = 0;
async function say(m: number, who: "小李" | "小林" | "机器人", text: string, more: Partial<NonNullable<RuleEvent["message"]>> = {}) {
  const when = at(m), id = `om_${++n}`, sender = { 小李: "ou_guest", 小林: "ou_member", 机器人: "ou_bot" }[who];
  await run(app.db, "insert into lark_messages(message_id,chat_id,sender_id,sender_name,sender_kind,content,create_ms) values(?,?,?,?,?,?,?)", id, chat.id, sender, who, who === "机器人" ? "app" : "user", text, Date.parse(when));
  await dispatchRuleEvent(app, { key: `lark:${id}`, kind: "message", at: when, via: "bot", bot: "main", chat, sender: { id: sender, name: who, kind: who === "机器人" ? "bot" : "user", guest: who === "小李" },
    message: { id, text, type: "text", mentionsOwner: false, mentionsBot: false, ...more } });
  return id;
}
const round = async () => (await listSituations(app, "owner", { contextId }))[0];
const stage = async () => (await guestStage(app, (await round()).id))!;
const guestRuns = () => all<{ id: string; input: string; status: string }>(app.db, "select id,input,status from runs where kind='guest' order by rowid");
async function tick(m: number) { at(m); await tickGuests(app); }
async function answer(m: number, text: string | null) {
  at(m);
  await run(app.db, "update runs set status=?, output=? where id=?", text === null ? "failed" : "done", JSON.stringify(text === null ? {} : { verdict: "answer", reason: "", answer: text }), (await guestRuns()).at(-1)!.id);
  await tickGuests(app);
}
const posted = () => create.mock.calls.map(([a]) => JSON.stringify(a));
// 主助手的轮次和群里的回答只排上，不真的跑；访客的轮次由各条测试替它答完。
const said = async (conversationId: string) => (await all<{ text: string; meta: string }>(app.db, "select text,meta from messages where conversation_id=? and role='user' order by rowid", conversationId)).map(m => ({ text: m.text, meta: JSON.parse(m.meta) }));
const toMain = async () => said((await round()).conversationId);
const inGroup = () => all<{ id: string; user_id: string; lane: string }>(app.db, `select r.id,r.user_id,r.lane from runs r join conversations c on c.id=r.lane where r.kind='ask' and c.channel='lark' order by r.rowid`);

it("发起人停 2 分钟才答；一直在说最多等 6 分钟；答复发到群里，主助手不出面", async () => {
  await say(0, "小李", "导出失败，编号 1001");
  await tick(1);
  expect(await guestRuns()).toHaveLength(0);
  await say(1.5, "小李", "报错是 E42");
  await tick(3);
  expect(await guestRuns()).toHaveLength(0);
  await say(3, "小李", "刚才又试了一次");
  await say(4.5, "小李", "还是不行");
  await say(5.9, "小李", "/催一下");
  await tick(6);
  expect(await guestRuns()).toHaveLength(1);
  const q = JSON.parse((await guestRuns())[0].input);
  expect(q).toMatchObject({ guestSpec: "duty", senderId: "ou_guest", chatId: chat.id, follow: (await round()).id });
  expect(q.text).toContain("编号 1001");
  expect(q.text).toContain("还是不行");
  expect(q.text).not.toContain("/催一下");
  await answer(7, "编号 1001 的配额用完了。");
  expect(posted()).toHaveLength(1);
  expect(posted()[0]).toContain("编号 1001 的配额用完了。");
  expect(posted()[0]).toContain("ou_guest");
  expect(await stage()).toMatchObject({ stage: "answered", answer: "编号 1001 的配额用完了。" });
  expect(await toMain()).toHaveLength(0);
});

it("查数的先查到的只先发一次，答完再发答复；草稿模式不单独发", async () => {
  await say(0, "小李", "导出失败，编号 1001");
  await tick(2);
  const [{ id }] = await guestRuns();
  await run(app.db, "update runs set status='running', output=? where id=?", JSON.stringify({ facts: "编号 1001 的配额是 0" }), id);
  await tick(3);
  await tick(3.5);
  expect(posted()).toHaveLength(1);
  expect(posted()[0]).toMatch(/先放查到的数据[\s\S]*配额是 0/);
  expect(await stage()).toMatchObject({ stage: "wait", run: { id, told: true } });
  await answer(5, "配额用完了，找小王加。");
  expect(posted()).toHaveLength(2);
  expect(posted()[1]).not.toContain("先放查到的数据");
  // 重查时也先发数据；结论没变要说一声，没答成再试时不重发，两次都没有也要说。
  const early = async (m: number, facts: string) => {
    at(m);
    await run(app.db, "update runs set status='running', output=? where id=?", JSON.stringify({ facts }), (await guestRuns()).at(-1)!.id);
    await tickGuests(app);
  };
  await say(10, "小李", "再补一个编号 1003");
  await tick(12);
  await early(12.5, "编号 1003 的配额是 8");
  await answer(13, "无需更新");
  expect(posted().slice(2)).toEqual([expect.stringContaining("配额是 8"), expect.stringContaining("结论和上次说的一样")]);
  await say(14, "小李", "还有编号 1004");
  await tick(16);
  await early(16.5, "编号 1004 的配额是 9");
  await answer(17, null);
  await tick(17.5);
  await early(18, "编号 1004 的配额是 9");
  await answer(18.5, null);
  expect(posted().slice(4)).toEqual([expect.stringContaining("配额是 9"), expect.stringContaining("原因这次没查出来")]);
  await saveContext(app, { id: contextId, kind: "situation", knobs: { reply: "draft" } });
  await say(20, "小李", "编号写错了，是 1002");
  await tick(22);
  await run(app.db, "update runs set status='running', output=? where id=?", JSON.stringify({ facts: "编号 1002 的配额是 5" }), (await guestRuns()).at(-1)!.id);
  await tick(23);
  expect(posted()).toHaveLength(6);
});

it("催促不重查；关键信息变了接着发一条新的；访客档案说无需更新就不出声", async () => {
  await say(0, "小李", "导出失败，编号 1001");
  await tick(2);
  await answer(3, "编号 1001 的配额用完了。");
  vi.spyOn(decision, "decisionReady").mockResolvedValue(true);
  const decide = vi.spyOn(decision, "decide").mockResolvedValue({ choice: "no", probabilities: { yes: 0.1, no: 0.9 }, by: "假的", confidence: 0.9 } as never);
  await say(10, "小李", "有人看吗");
  await tick(12);
  expect(decide).toHaveBeenCalledTimes(1);
  expect(await guestRuns()).toHaveLength(1);
  // 拿不准就再答一次。
  decide.mockResolvedValue({ choice: "no", probabilities: { yes: 0.45, no: 0.55 }, by: "假的", confidence: 0.55 } as never);
  await say(20, "小李", "编号写错了，是 1002");
  await tick(22);
  expect(await guestRuns()).toHaveLength(2);
  const q = JSON.parse((await guestRuns())[1].input);
  expect(q.text).toContain("1002");
  expect(q.context).toContain("编号 1001");
  expect(q.context.split("上次答复之后")[1]).toContain("1002");
  expect(q.note).toContain("无需更新");
  await answer(23, "编号 1002 没有问题。");
  expect(posted()).toHaveLength(2);
  expect(posted()[1]).toContain("编号 1002 没有问题。");
  await say(30, "小李", "我再说明一下编号 1002");
  await tick(32);
  await answer(33, "无需更新");
  expect(posted()).toHaveLength(2);
  expect((await stage()).answer).toBe("编号 1002 没有问题。");
});

it("没答成的再试一次，两次都没有就停下记到事项", async () => {
  await say(0, "小李", "导出失败，编号 1001");
  await tick(2);
  await answer(3, null);
  await tick(3);
  expect(await guestRuns()).toHaveLength(2);
  expect(JSON.parse((await guestRuns())[1].input).text).toContain("编号 1001");
  await answer(4, null);
  await tick(20);
  expect(await guestRuns()).toHaveLength(2);
  expect(posted()).toHaveLength(0);
  expect(await one(app.db, "select text from item_events where item_id=? and text like '%两次都没有答出来%'", (await round()).itemId)).toBeTruthy();
});

it("成员在群里开口就交接：带上访客的答复，只总结和补充，不给深查的工具", async () => {
  await say(0, "小李", "导出失败，编号 1001");
  await tick(2);
  await answer(3, "编号 1001 的配额用完了。");
  await say(5, "小林", "我来看");
  expect(await stage()).toMatchObject({ stage: "taken", taken: { by: "小林", how: "spoke" } });
  const [handed] = await toMain();
  expect(handed.meta).toMatchObject({ situationHandover: true, addressed: true });
  expect(handed.text).toContain("编号 1001 的配额用完了。");
  expect(handed.text).toContain("我来看");
  const hand = [{ meta: handed.meta }];
  expect((await guestFollowTurn(app, await round(), hand)).deny).toEqual(expect.arrayContaining(["run_protected_command", "run_agent", "wake"]));
  expect(await situationPrompt(app, await round(), "", false, true, hand)).toMatch(/只做交接[\s\S]*群里的 omem 成员都能点/);
  // 之后的新消息攒着给主助手，访客档案不再答；斜杠指令和 @ 机器人的不算。
  await say(8, "小李", "编号写错了，是 1002");
  await say(9, "小林", "/指派 小王");
  await say(9.5, "小林", "@助手 帮忙查一下", { mentionsBot: true });
  await tick(12);
  expect(await toMain()).toHaveLength(2);
  expect((await toMain())[1]).toMatchObject({ meta: { situationRoutine: true }, text: expect.stringContaining("1002") });
  expect(await guestRuns()).toHaveLength(1);
  const routine = [{ meta: { situationRoutine: true } }];
  expect(await situationPrompt(app, await round(), "", false, true, routine)).toContain("你只补充");
  expect((await guestFollowTurn(app, await round(), [...routine, { meta: { situationOwner: true } }])).deny).toEqual([]);
  await saveContext(app, { id: contextId, kind: "situation", knobs: { guest: { spec: "duty", after: "investigate" } } });
  expect(await guestFollowTurn(app, await round(), routine)).toEqual({ note: "", deny: [] });
});

it("拉进群：答过以后进来的成员才算接手，建群时一起拉进来的不算", async () => {
  const joins = (kind: "user" | "guest") => dispatchRuleEvent(app, { key: `join-${++n}`, kind: "member-added", at: new Date().toISOString(), via: "bot", bot: "main", chat, member: { kind, name: "小林" } });
  await say(0, "小李", "导出失败，编号 1001");
  await joins("user");
  expect((await stage()).stage).toBe("wait");
  await tick(2);
  await answer(3, "编号 1001 的配额用完了。");
  await joins("guest");
  expect((await stage()).stage).toBe("answered");
  await joins("user");
  expect(await stage()).toMatchObject({ stage: "taken", taken: { how: "joined" } });
  expect(await toMain()).toHaveLength(1);
});

it("第一次还没答完成员就开口：停掉那一轮，不再往群里发", async () => {
  await say(0, "小李", "导出失败，编号 1001");
  await tick(2);
  const id = (await guestRuns())[0].id;
  await say(2.5, "小林", "我来看");
  expect((await one<{ status: string }>(app.db, "select status from runs where id=?", id))!.status).toBe("cancelled");
  await tick(5);
  expect(posted()).toHaveLength(0);
  expect((await toMain())[0].text).toContain("还没有答过");
});

it("只记不发时只保存回复，草稿先给本人确认，确认的卡片能发出去", async () => {
  await saveContext(app, { id: contextId, kind: "situation", knobs: { reply: "shadow" } });
  await say(0, "小李", "导出失败，编号 1001");
  await tick(2);
  await answer(3, "编号 1001 的配额用完了。");
  expect(posted()).toHaveLength(0);
  expect(JSON.parse((await one<{ data: string }>(app.db, "select data from situation_marks where kind='shadow'"))!.data)).toMatchObject({ by: "guest", evidence: "编号 1001 的配额用完了。" });
  await saveContext(app, { id: contextId, kind: "situation", knobs: { reply: "draft" } });
  vi.spyOn(decision, "decisionReady").mockResolvedValue(false);
  await say(10, "小李", "编号写错了，是 1002");
  await tick(12);
  await answer(13, "编号 1002 没有问题。");
  expect(posted()).toHaveLength(1);
  expect(posted()[0]).toContain("待确认的回复");
  expect(posted()[0]).toContain("ou_owner");
  const card = (await one<{ message_id: string }>(app.db, "select message_id from card_interactions where purpose='draft' and status='open'"))!;
  const { handleCardAction } = await import("../../../src/adapters/channels/lark/bot/lark-actions.ts");
  const r = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: card.message_id, open_chat_id: "oc_dm" }, action: { value: { action: "send" } } }, async () => "本人");
  expect(r.toast).toMatchObject({ content: "已发送" });
  expect(posted()).toHaveLength(2);
  expect(posted()[1]).toContain(chat.id);
  expect(posted()[1]).toContain("编号 1002 没有问题。");
});

it("下一步按钮贴在群里：成员都能点，按点的人的身份做，每个只做一次", async () => {
  // 夜里也跟着总结当场贴：免打扰只管找本人的卡。
  app.config.timezone = "UTC";
  expect(await inQuietHours(app, new Date())).toBe(true);
  await say(0, "小李", "导出失败，编号 1001");
  await tick(2);
  await answer(3, "编号 1001 的配额用完了。");
  await say(5, "小林", "我来看");
  const main = (await one<{ id: string }>(app.db, "select id from runs where lane=? and kind='ask' order by rowid desc limit 1", (await round()).conversationId))!;
  const ctx = { app, userId: "owner", actor: "agent" as const, role: "assistant" as const, runId: main.id, spaceId: "personal", spaces: null, tools: null };
  const reply = await callTool(ctx, "suggest_next", { options: [{ label: "查配额记录", message: "查编号 1001 最近的配额记录" }, "拟转派说明", "看最近三天的报错"] });
  expect(reply.isError, reply.text).toBe(false);
  expect(reply.text).toContain("群里的 omem 成员都能点");
  registerLarkAsks(app, () => "ou_owner");
  await showSuggestions(app, main.id);
  await vi.waitFor(() => expect(posted()).toHaveLength(2));
  const card = posted().at(-1)!;
  expect(card).toContain(chat.id);
  expect(card).toContain("查配额记录");
  const [ask] = await listAsks(app, { status: "pending", conversationId: (await round()).conversationId });
  const { message_id } = (await one<{ message_id: string }>(app.db, "select message_id from card_interactions where json_extract(payload,'$.askId')=?", ask.id))!;
  const { handleCardAction } = await import("../../../src/adapters/channels/lark/bot/lark-actions.ts");
  const click = (who: string, choice: number) => handleCardAction(app, { operator: { open_id: who }, context: { open_message_id: message_id, open_chat_id: chat.id }, action: { value: { action: `ask:${choice}` } } }, async () => "某人");
  expect((await click("ou_guest", 0)).toast).toMatchObject({ type: "error", content: "只有这个群里的 omem 成员能点" });
  expect(await inGroup()).toHaveLength(0);
  const ok = await click("ou_member", 0);
  expect(ok.toast).toMatchObject({ type: "success" });
  expect(JSON.stringify(ok.card)).toMatch(/✓ 查配额记录[\s\S]*小林/);
  const [turn] = await inGroup();
  expect(turn.user_id).toBe("member");
  expect((await said(turn.lane))[0]).toMatchObject({ text: expect.stringContaining("查编号 1001 最近的配额记录"), meta: { userId: "member", externalId: message_id } });
  expect(JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id=?", turn.id))!.input)).toMatchObject({ postAnswer: true });
  expect((await click("ou_member", 0)).toast).toMatchObject({ type: "error", content: expect.stringContaining("已经点过") });
  // 同一张卡上另一位成员点别的一步，另起他自己的一轮。
  await createUser(app, { id: "other", name: "小王" });
  await linkIdentity(app, "other", "lark", "ou_other");
  expect((await click("ou_other", 1)).toast).toMatchObject({ type: "success" });
  expect((await inGroup()).map(x => x.user_id)).toEqual(["member", "other"]);
  // 网页上别的成员点不了；跟进结束后剩下的按钮也不再能点。
  await expect(answerAsk(app, ask.id, { choice: 2, by: "member" })).rejects.toThrow("只有这个群里");
  await finishSituation(app, "owner", (await round()).id, "处理完了");
  await vi.waitFor(async () => expect((await one<{ status: string }>(app.db, "select status from asks where id=?", ask.id))!.status).toBe("cancelled"));
  expect(await inGroup()).toHaveLength(2);
  // 结束后还有学习那一步在排，等它排完再收。
  await new Promise(r => setTimeout(r, 300));
});

it("没跑起来的按钮还给大家；设置不全时说清楚缺什么", async () => {
  await say(0, "小李", "导出失败，编号 1001");
  await say(1, "小林", "我来看");
  const main = (await one<{ id: string }>(app.db, "select id from runs where lane=? and kind='ask' order by rowid desc limit 1", (await round()).conversationId))!;
  await callTool({ app, userId: "owner", actor: "agent", role: "assistant", runId: main.id, spaceId: "personal", spaces: null, tools: null }, "suggest_next", { options: ["查配额记录"] });
  const [ask] = await listAsks(app, { status: "pending", conversationId: (await round()).conversationId });
  // 这个群的会话正在复盘，成员说不了话：点了也跑不起来。
  const thread = (await resolveThread(app, { channel: "lark", chatId: chat.id, isGroup: true, userId: "owner" })).thread;
  await updateThread(app, thread.id, { settings: { conversationReview: "x" } as never });
  await expect(answerAsk(app, ask.id, { choice: 0, by: "member", at: { chatId: chat.id } })).rejects.toThrow("复盘会话");
  expect((await listAsks(app, { status: "pending", conversationId: (await round()).conversationId }))[0]).toMatchObject({ steps: {} });
  await updateThread(app, thread.id, { settings: { conversationReview: undefined } as never });
  await answerAsk(app, ask.id, { choice: 0, by: "member", at: { chatId: chat.id } });
  expect((await listAsks(app, { conversationId: (await round()).conversationId }))[0]).toMatchObject({ status: "answered", steps: { 0: { by: "member" } } });

  const set = (knobs: Record<string, unknown>) => () => saveContext(app, { id: contextId, kind: "situation", knobs: knobs as never });
  await expect(set({ reply: "none" })).rejects.toThrow("只记不发");
  await expect(set({ instanceKey: undefined })).rejects.toThrow("按群分次");
  await expect(set({ guest: { spec: "没有这份" } })).rejects.toThrow();
  await expect(set({ guest: { spec: "duty", settleMinutes: 999 } })).rejects.toThrow("访客档案的设置不对");
});
