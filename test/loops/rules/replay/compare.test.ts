import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { knownBots } from "../../../../src/adapters/channels/lark/identity/lark-invite.ts";
import { all, run } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { keyPaused } from "../../../../src/kernel/agent/backends/capacity.ts";
import * as oneshot from "../../../../src/kernel/agent/backends/oneshot.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import * as notify from "../../../../src/kernel/asks/notify.ts";
import { ruleContext, type RuleContextChannel } from "../../../../src/loops/rules/channel-points.ts";
import { eventFromRow, judge, replayRule, testRule } from "../../../../src/loops/rules/engine.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import type { RuleInput } from "../../../../src/loops/rules/types.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const at = Date.now() - 600_000;
const rule = (word: string): RuleInput => ({
  name: "项目 A 提醒", description: word, conditions: { field: "message.text", op: "contains", value: word }, actions: [{ type: "notify" }],
});
const model = (word: string): RuleInput => ({ ...rule(word), judge: "code+ai", judgeWith: "general" });
const yes = JSON.stringify({ match: true, reason: "需要关注" });

async function message(n: number, content: string, sender = "小王", parent?: string, thread?: string) {
  const row = { message_id: `om_${n}`, chat_id: "oc_a", thread_id: thread ?? null, sender_id: null, sender_name: sender,
    sender_kind: sender === "本人" ? "owner" : "user", msg_type: "text", content, create_ms: at + n, mentions: "[]" };
  await run(app.db, `insert into lark_messages(message_id,chat_id,thread_id,sender_id,sender_name,sender_kind,msg_type,content,create_ms,mentions,parent_id)
    values(?,?,?,?,?,?,?,?,?,?,?)`, ...Object.values(row), parent ?? null);
  return row;
}

beforeEach(async () => {
  app = await testApp();
  vi.spyOn(ruleContext("lark") as Required<RuleContextChannel>, "capturedOwnerId").mockResolvedValue("ou_capture");
  vi.spyOn(oneshot, "askModel").mockResolvedValue(null);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setDecisionFetchForTests(null);
  setLarkCliForTests(null);
  app.db.close();
});

it("分组各取最近十条，命中数和差异数统计整批", async () => {
  await run(app.db, "insert into lark_cursors(chat_id,name,chat_mode,last_time,last_ids,updated_at) values('oc_a','项目 A','group',0,'[]',?)", new Date().toISOString());
  for (let i = 0; i < 65; i++) await message(i, "发布");
  await message(65, "上线" + "了".repeat(210));
  await message(66, "发布上线");
  await message(67, "收到");
  const r = await replayRule(app, "owner", rule("发布"), rule("上线"));
  expect(r).toMatchObject({
    checked: 68, compared: 68, oldHits: 66, newHits: 2, actionsChanged: false,
    oldOnly: { total: 65 }, newOnly: { total: 1 }, changed: { total: 1 }, unjudged: { total: 0 },
  });
  expect(r.oldOnly.samples.map(s => s.messageId)).toEqual(Array.from({ length: 10 }, (_, i) => `om_${64 - i}`));
  expect(r.newOnly.samples).toEqual([{ messageId: "om_65", chat: "项目 A", sender: "小王", text: "上线" + "了".repeat(198),
    at: new Date(at + 65).toISOString(), oldReason: null, newReason: "消息内容包含 上线" }]);
  expect(r.changed.samples).toMatchObject([{ messageId: "om_66", oldReason: "消息内容包含 发布", newReason: "消息内容包含 上线" }]);
});

it("两版动作同名但参数不同也算变化，没改动的共同命中只计数", async () => {
  await message(1, "发布");
  const old = await saveRule(app, rule("发布"));
  const same = await replayRule(app, "owner", old.id, { ...rule("发布"), name: "改名" });
  expect(same).toMatchObject({ oldHits: 1, newHits: 1, actionsChanged: false, changed: { total: 0 } });
  const changed = await replayRule(app, "owner", old.id, { ...rule("发布"), actions: [{ type: "notify", urgent: true }] });
  expect(changed).toMatchObject({ actionsChanged: true, changed: { total: 1, samples: [{ oldReason: "消息内容包含 发布", newReason: "消息内容包含 发布" }] } });
});

it("按已采集的回复、话题和等待截止时间判断 unless，跳过的消息不占模型名额", async () => {
  const live = vi.spyOn(ruleContext("lark")!, "discussion").mockResolvedValue([]);
  await message(1, "发布进展");
  await message(2, "已处理", "小林", "om_1");
  await message(3, "发布进展", "小王", undefined, "t");
  await message(4, "我来处理", "本人", undefined, "t");
  await message(5, "发布进展", "小王", undefined, "other");
  await message(70_000, "稍后发", "小林", undefined, "other");
  vi.mocked(oneshot.askModel).mockResolvedValue(yes);
  const next: RuleInput = { ...model("发布"), trigger: { unless: ["answered", "owner-engaged"], waitMinutes: 1 } };
  const r = await replayRule(app, "owner", rule("发布"), next, { ai: true });
  expect(r).toMatchObject({ oldHits: 3, newHits: 1, oldOnly: { total: 2 }, changed: { total: 1, samples: [{ messageId: "om_5" }] } });
  expect(live).not.toHaveBeenCalled();
  expect(oneshot.askModel).toHaveBeenCalledTimes(1);
  expect(vi.mocked(oneshot.askModel).mock.calls[0][1]).not.toContain("稍后发");
});

it("试运行先筛条件再问模型，没抽到的消息不算命中", async () => {
  for (let n = 0; n < 7; n++) await message(n, "发布");
  await message(7, "收到");
  const input = model("发布");
  const preview = await testRule(app, "owner", input);
  expect(preview.checked).toBe(8);
  expect(preview.matches).toHaveLength(7);
  expect(preview.matches[0]).toMatchObject({ by: "code", reason: "消息内容包含 发布" });
  expect((await testRule(app, "owner", { ...input, judge: "ai", conditions: null })).checked).toBe(0);
  expect(oneshot.askModel).not.toHaveBeenCalled();

  vi.mocked(oneshot.askModel).mockResolvedValue(JSON.stringify({ match: false, reason: "已经处理" })).mockResolvedValueOnce(yes);
  const trial = await testRule(app, "owner", input, { ai: true });
  expect(oneshot.askModel).toHaveBeenCalledTimes(5);
  expect(trial.matches.map(m => m.messageId)).toEqual(["om_6"]);
  expect(trial.checked).toBe(6);
  for (let n = 8; n < 60; n++) await message(n, "发布");
  const capped = await testRule(app, "owner", rule("发布"));
  expect(capped.matches).toHaveLength(50);
  expect(capped.checked).toBe(50);
});

it("两版从需判断的消息中共抽五条，各自只问条件命中的，没答和没抽到的单列", async () => {
  for (const [n, text] of ["发布上线", "上线", "发布", "发布上线", "发布上线", "上线", "发布", "收到"].entries()) await message(n, text + n);
  const calls: string[] = [];
  vi.mocked(oneshot.askModel).mockImplementation(async (_app, prompt, opts) => {
    expect(opts).toMatchObject({ task: "rule-judge-replay", userId: "owner" });
    const word = /规则：(发布|上线)/.exec(prompt)![1];
    const n = /消息：\D+(\d+)/.exec(prompt)![1];
    calls.push(word + n);
    if (n === "4" && word === "上线") return null;
    return n === "3" && word === "发布" ? JSON.stringify({ match: false, reason: "已结束" }) : yes;
  });
  const r = await replayRule(app, "owner", model("发布"), model("上线"), { ai: true });
  expect(calls).toEqual(["发布6", "上线5", "发布4", "上线4", "发布3", "上线3", "发布2"]);
  expect(r).toMatchObject({ checked: 8, compared: 5, oldHits: 2, newHits: 2, oldOnly: { total: 2 }, newOnly: { total: 2 },
    changed: { total: 0 }, unjudged: { total: 3, samples: [{ messageId: "om_4", why: "模型没有给出判断" }, { messageId: "om_1", why: "未抽到" }, { messageId: "om_0" }] } });
});

it("没选模型时只比两边都能确定的，纯模型规则的消息全部列为没判", async () => {
  await message(1, "发布");
  await message(2, "上线");
  const mixed = await replayRule(app, "owner", rule("发布"), model("上线"));
  expect(mixed).toMatchObject({ checked: 2, compared: 1, oldHits: 1, newHits: 0, unjudged: { total: 1 } });
  const ai: RuleInput = { ...model("上线"), judge: "ai", conditions: null };
  expect(await replayRule(app, "owner", rule("发布"), ai)).toMatchObject({ compared: 0, oldHits: 0, newHits: 0, unjudged: { total: 2 } });
  expect(oneshot.askModel).not.toHaveBeenCalled();
});

it("每次至多判断十次，同一条规则回放共用小时上限，正常判断仍有额度", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const saved = await saveRule(app, model("发布"));
  const row = await message(0, "发布");
  for (let n = 1; n <= 5; n++) await message(n, "发布");
  vi.mocked(oneshot.askModel).mockResolvedValue(yes);
  for (let i = 0; i < 6; i++) {
    const r = await replayRule(app, "owner", saved.id, saved, { ai: true });
    expect(r).toMatchObject({ compared: 5, oldHits: 5, newHits: 5, unjudged: { total: 1 } });
  }
  expect(await replayRule(app, "owner", saved.id, saved, { ai: true })).toMatchObject({ compared: 0, unjudged: { total: 6 } });
  expect(oneshot.askModel).toHaveBeenCalledTimes(60);
  expect(await judge(app, saved, await eventFromRow(app, row))).toMatchObject({ match: true });
  expect(oneshot.askModel).toHaveBeenLastCalledWith(app, expect.any(String), expect.objectContaining({ task: "rule-judge" }));
});

it("两版都用规则选定的决策路线，投票留在内存里，只有 P3 记账", async () => {
  await message(1, "发布");
  app.config.ai.providers = [{ id: "demo", name: "甲", kind: "openai", backends: [] }];
  setKey(app.home, "demo", "demo-key");
  app.config.ai.decision.routes = { "rule-judge": ["tier"] };
  app.config.ai.decision.tiers = { tier: { agree: "all", models: [{ provider: "demo", model: "small" }] } };
  const ask = vi.fn(async () => Response.json({ answers: [{ name: "q", type: "predicate", probability: 0.9 }] }));
  setDecisionFetchForTests(ask);
  const ai: RuleInput = { ...rule("发布"), judge: "ai" };
  expect(await replayRule(app, "owner", ai, ai, { ai: true })).toMatchObject({ compared: 1, oldHits: 1, newHits: 1 });
  expect(ask).toHaveBeenCalledTimes(2);
  expect(oneshot.askModel).not.toHaveBeenCalled();
  expect(await all(app.db, "select task,lane,sends from model_sends")).toEqual([{ task: "rule-judge-replay", lane: "P3", sends: 2 }]);
  expect(await all(app.db, "select id from decisions")).toEqual([]);
});

it("决策出错或 P3 用完时，没判的消息不计入差异，也不通知或暂停密钥", async () => {
  for (let n = 0; n < 5; n++) await message(n, "发布");
  app.config.ai.providers = [{ id: "demo", name: "甲", kind: "openai", backends: [] }];
  app.config.ai.decision = { provider: "demo", model: "small", fallback: "none", gatekeeper: true };
  app.config.agents.capacity.lanes = { P3: { perDay: 4 } };
  setKey(app.home, "demo", "demo-key");
  const alarm = vi.spyOn(notify, "notifyHost");
  const recurring = vi.spyOn(notify, "notifyHostRecurring");
  const ask = vi.fn(async () => new Response("失败", { status: 503 })).mockResolvedValueOnce(new Response("拒绝", { status: 401 }));
  setDecisionFetchForTests(ask);
  const r = await replayRule(app, "owner", rule("发布"), { ...rule("发布"), judge: "ai" }, { ai: true });
  expect(r).toMatchObject({ compared: 0, oldHits: 0, oldOnly: { total: 0 }, unjudged: { total: 5 } });
  expect(ask).toHaveBeenCalledTimes(4);
  expect(await keyPaused(app, "demo")).toBeNull();
  expect(alarm).not.toHaveBeenCalled();
  expect(recurring).not.toHaveBeenCalled();
});

it("同群的两版共用机器人名单，回放查到的名字不写入邀请名单", async () => {
  await message(1, "发布");
  await message(2, "发布");
  const read = vi.fn(async () => ({ data: { bots: [{ app_id: "cli_a", name: "项目 A 助手" }] } }));
  setLarkCliForTests(read);
  const byBot: RuleInput = { ...rule("发布"), conditions: { field: "chat.bots", op: "contains", value: "助手" } };
  const before = await knownBots(app);
  expect(await replayRule(app, "owner", byBot, byBot)).toMatchObject({ oldHits: 2, newHits: 2 });
  expect(read).toHaveBeenCalledTimes(1);
  expect(await knownBots(app)).toEqual(before);
});

it.each(["meeting", "schedule", "omem"] as const)("任一版是 %s 就说明范围，不取消息或会议", async event => {
  const other: RuleInput = { ...rule("发布"), trigger: { event } };
  const meetings = vi.spyOn(ruleContext("lark") as Required<RuleContextChannel>, "recentMeetings").mockReturnValue([]);
  for (const [a, b] of [[other, rule("发布")], [rule("发布"), other]]) {
    expect(await replayRule(app, "owner", a, b)).toMatchObject({ checked: 0, compared: 0, note: expect.stringContaining("新消息") });
  }
  expect(meetings).not.toHaveBeenCalled();
  expect(ruleContext("lark")!.capturedOwnerId).not.toHaveBeenCalled();
});
