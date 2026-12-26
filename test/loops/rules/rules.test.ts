import { describe, expect, it, vi } from "vitest";
import { saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { listNotifications } from "../../../src/kernel/asks/notify.ts";
import { describe as describeCond, evaluate, eventReader } from "../../../src/loops/rules/conditions.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { larkChannelInstance } from "../../../src/adapters/channels/lark/channel/instance.ts";
import { registerChannel } from "../../../src/kernel/channels/registry.ts";
import { issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { followedTopic, setDiscussionForTests, type Said } from "../../../src/loops/rules/context.ts";
import { dispatchRuleEvent, fireAfterWait, fireScheduledRule, judge, testRule } from "../../../src/loops/rules/engine.ts";
import * as compile from "../../../src/loops/rules/compile.ts";
import { settingsPatch, settingsView } from "../../../src/kernel/identity/settings-sections.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { deleteRule, getRule, listFirings, saveRule } from "../../../src/loops/rules/store.ts";
import type { Condition, RuleEvent } from "../../../src/loops/rules/types.ts";
import { testApp } from "../../helpers.ts";
import { getRun } from "../../../src/kernel/agent/run/runs.ts";

const msg = (over: Partial<RuleEvent["message"]> = {}, chat = { id: "oc_alerts", name: "项目 A 报警群", kind: "group" as const }, sender: RuleEvent["sender"] = { name: "小王", email: "wang@example.com", kind: "bot" }): RuleEvent => ({
  key: `lark:${over.id ?? "om_1"}`,
  kind: "message",
  at: new Date().toISOString(),
  chat,
  sender,
  message: { id: "om_1", text: "CPU 使用率超过 90%", type: "interactive", mentionsOwner: false, mentionsBot: false, topicId: null, cardTitle: "P1 报警", ...over },
  via: "test",
});

it.each(["owner", "chat"] as const)("keeps hidden thinking independent from success delivery and reports failures to %s once", async failureTo => {
  const app = await testApp();
  const sent: string[] = [];
  setLarkClient({ im: { message: { create: async ({ data }: any) => { sent.push(data.receive_id); return { code: 0, data: { message_id: "om_failure" } }; } } } });
  const unregister = registerChannel(app, larkChannelInstance(app, "main"));
  try {
    const thread = await createThread(app, { channel: "lark", key: "oc_reports", spaceId: "personal", userId: "owner" });
    const rule = await saveRule(app, { name: "每周提醒", description: "成功发群提醒，失败按所选位置报告", enabled: true,
      trigger: { event: "schedule", cron: "0 15 * * 4" }, judge: "code", conversationId: thread.id,
      actions: [{ type: "agent", spec: "assistant", reply: "auto", hideThinking: true, failureTo, task: "复制后发提醒" }],
    });
    await fireScheduledRule(app, rule.id);
    const runId = (await listFirings(app, rule.id))[0].results[0].runId!;
    const input = (await getRun(app, runId)).input;
    expect(input).toMatchObject({ threadId: thread.id, hideThinking: true, rule: { failureTo, failureChatId: "oc_reports" }, lark: { chats: ["oc_reports"] } });
    expect(input.task).toContain("report_rule_failure");
    const ctx = { app, runId, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner", larkChats: ["oc_reports"] };
    const results = await Promise.all([callTool(ctx, "report_rule_failure", { summary: "复制失败，尚未发提醒" }), callTool(ctx, "report_rule_failure", { summary: "复制失败" })]);
    expect(results.every(r => !r.isError)).toBe(true);
    expect((await getRun(app, runId)).output.ruleFailure).toMatchObject({ to: failureTo });
    expect(sent).toEqual(failureTo === "chat" ? ["oc_reports"] : []);
    expect((await listNotifications(app, "owner")).filter(n => n.title.includes("每周提醒"))).toHaveLength(failureTo === "owner" ? 1 : 0);
    expect((await callTool({ ...ctx, runId: null }, "report_rule_failure", { summary: "不属于运行" })).isError).toBe(true);
  } finally { unregister(); setLarkClient(null); app.db.close(); }
});

describe("rule conditions", () => {
  it("evaluates fields with and/or/not and reads unknown fields as not matching", async () => {
    const c: Condition = {
      all: [
        { field: "chat.name", op: "contains", value: "报警" },
        { any: [{ field: "sender.name", op: "in", value: ["小王", "小李"] }, { field: "sender.email", op: "endsWith", value: "@ops.example.com" }] },
        { field: "message.type", op: "equals", value: "interactive" },
        { not: { field: "message.text", op: "matches", value: "已恢复|resolved" } },
      ],
    };
    expect(await evaluate(c, eventReader(msg()))).toBe(true);
    expect(await evaluate(c, eventReader(msg({ text: "已恢复：CPU 正常" })))).toBe(false);
    expect(await evaluate(c, eventReader(msg({}, undefined, { name: "小张", kind: "user" })))).toBe(false);
    // A field the event does not have never matches (no chat on a schedule tick).
    expect(await evaluate({ field: "chat.name", op: "contains", value: "" }, eventReader({ key: "s", kind: "schedule", at: "", via: "test" }))).toBe(false);
    // Bots are read only when asked, once.
    let calls = 0;
    const read = eventReader(msg(), { chatBots: async () => (calls++, [{ appId: "cli_qa", name: "问答机器人" }, { appId: "cli_own", name: "小王的助理" }]), isOwnApp: id => id === "cli_own" });
    expect(await evaluate({ any: [{ field: "chat.bots", op: "contains", value: "问答" }, { field: "chat.bots", op: "contains", value: "报警" }] }, read)).toBe(true);
    // omem's own bot is recognized by app id, whatever it is named.
    expect(await evaluate({ field: "chat.hasOwnBot", op: "is", value: true }, read)).toBe(true);
    expect(await evaluate({ field: "chat.hasOwnBot", op: "is", value: false }, eventReader(msg(), { chatBots: async () => [{ appId: "cli_qa", name: "omem" }], isOwnApp: id => id === "cli_own" }))).toBe(true);
    // Unknown (no member list): neither true nor false fires.
    expect(await evaluate({ field: "chat.hasOwnBot", op: "is", value: false }, eventReader(msg(), { chatBots: async () => null, isOwnApp: id => id === "cli_own" }))).toBe(false);
    expect(calls).toBe(1);
    expect(describeCond(c)).toBe("群名包含 报警，并且（发送人是其中之一 小王、小李，或者发送人邮箱结尾是 @ops.example.com），并且消息类型（text / post / interactive 卡片 / image / file…）是 interactive，并且不是（消息内容匹配 已恢复|resolved）");
  });
});

describe("rules", () => {
  it.each([[undefined, 60], [1, 1], [0, 0]] as const)("rules.aiPerHour 设为 %s 时，每条规则每小时最多判断 %i 次", async (configured, limit) => {
    const app = await testApp();
    const model = vi.spyOn(compile, "aiJudge").mockResolvedValue({ match: false, reason: "无关" });
    const at = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    setDiscussionForTests(async () => []);
    try {
      expect(() => settingsPatch(app.config, { rules: { aiPerHour: -1 } })).toThrow();
      if (configured !== undefined) Object.assign(app.config, settingsPatch(app.config, { rules: { aiPerHour: configured } }));
      expect(settingsView(app.config, s => s === "assistant", true)).toHaveProperty("rules.aiPerHour", limit);
      const rule = await saveRule(app, { name: "值班", description: "提醒我处理报警", enabled: true, judge: "ai", actions: [{ type: "notify" }] });
      for (let i = 0; i < limit; i++) expect((await judge(app, rule, msg())).by).toBe("ai");
      const reason = `这一小时已请模型判断 ${limit} 次`;
      expect(await judge(app, rule, msg())).toEqual({ match: false, by: "limit", reason });
      expect((await fireAfterWait(app, rule.id, "lark:om_wait", msg({ id: "om_wait" }))).summary).toBe(`跳过：${reason}`);
      expect(model).toHaveBeenCalledTimes(limit);
      clock.mockReturnValue(at + 3600_000);
      expect((await judge(app, rule, msg())).by).toBe(limit ? "ai" : "limit");
    } finally {
      setDiscussionForTests(null);
      clock.mockRestore();
      model.mockRestore();
      app.db.close();
    }
  });

  it("fires once per event (or once per chat), logs it and runs its actions", async () => {
    const app = await testApp();
    const r = await saveRule(app, { name: "报警卡片", description: "报警群里的报警卡片通知我", enabled: true, conditions: { all: [{ field: "chat.name", op: "contains", value: "报警" }, { field: "message.type", op: "equals", value: "interactive" }] }, judge: "code", actions: [{ type: "notify", urgent: true }] });
    await dispatchRuleEvent(app, msg());
    // The same message again (the bot and the capture both saw it): handled once.
    await dispatchRuleEvent(app, msg());
    await dispatchRuleEvent(app, msg({ id: "om_2", type: "text" }));
    expect(await listFirings(app, r.id)).toHaveLength(1);
    expect((await getRule(app, r.id)).hits).toBe(1);
    const n = (await listNotifications(app, "owner")).find((x) => x.title === "规则「报警卡片」");
    expect(n?.body).toContain("CPU 使用率超过 90%");
    expect(n?.urgency).toBe("urgent");

    // once per chat: the second message in the same chat does not fire again.
    const perChat = await saveRule(app, { name: "值班群", description: "值班群里我被 @ 就优先采集", enabled: true, trigger: { event: "message", once: "chat" }, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "notify", urgent: false }] });
    await dispatchRuleEvent(app, msg({ id: "om_3", mentionsOwner: true }));
    await dispatchRuleEvent(app, msg({ id: "om_4", mentionsOwner: true }));
    expect(await listFirings(app, perChat.id)).toHaveLength(1);
    expect((await listFirings(app, perChat.id))[0].eventKey).toBe("chat:oc_alerts");

    // Disabled rules do nothing.
    const off = await saveRule(app, { name: "关掉的", description: "x", enabled: false, conditions: { field: "chat.name", op: "contains", value: "报警" }, judge: "code", actions: [{ type: "notify", urgent: false }] });
    await dispatchRuleEvent(app, msg({ id: "om_5" }));
    expect(await listFirings(app, off.id)).toHaveLength(0);
    app.db.close();
  });

  it("hands an event to an agent that may only post where the rule allows", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "alert-analyst", description: "分析报警", prompt: "分析报警。" }, "user");
    const quiet = await saveRule(app, { name: "只告诉我", description: "报警交给 alert-analyst，结论告诉我", enabled: true, conditions: { field: "chat.name", op: "contains", value: "报警" }, judge: "code", actions: [{ type: "agent", spec: "alert-analyst", task: "看看要不要关注", ownTopic: false, reply: "none" }] });
    await dispatchRuleEvent(app, msg({ id: "om_10" }));
    const f = (await listFirings(app, quiet.id))[0];
    expect(f.results[0]).toMatchObject({ action: "agent", ok: true });
    const runRow = await one<{ input: string }>(app.db, "select input from runs where id = ?", f.results[0].runId!);
    const input = JSON.parse(runRow!.input);
    expect(input).toMatchObject({ spec: "alert-analyst", rule: { id: quiet.id }, lark: { chats: [], draft: false } });
    expect(input.threadId).toBeUndefined();
    expect(input.task).toContain("CPU 使用率超过 90%");
    expect(input.task).toContain("看看要不要关注");

    const auto = await saveRule(app, { name: "直接回复", description: "报警交给 alert-analyst，直接在群里回复", enabled: true, conditions: { field: "chat.name", op: "contains", value: "报警" }, judge: "code", actions: [{ type: "agent", spec: "alert-analyst", task: "", ownTopic: false, reply: "auto" }] });
    await dispatchRuleEvent(app, msg({ id: "om_11" }));
    const autoInput = JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id = ?", (await listFirings(app, auto.id))[0].results[0].runId!))!.input);
    expect(autoInput.lark).toEqual({ chats: ["oc_alerts"], draft: false });
    expect((await one<{ external_id: string }>(app.db, "select external_id from conversations where id = ?", autoInput.threadId))?.external_id).toBe("oc_alerts");

    // Urgent / members-only messages only when the rule allows them, and the agent is told when to use them.
    const urgent = await saveRule(app, { name: "严重报警加急", description: "P0 报警加急值班的小王", enabled: true, conditions: { field: "message.text", op: "contains", value: "CPU" }, judge: "code", actions: [{ type: "agent", spec: "alert-analyst", task: "P0 时加急小王", ownTopic: false, reply: "auto", allowUrgent: true }] });
    await dispatchRuleEvent(app, msg({ id: "om_13" }));
    const urgentInput = JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id = ?", (await listFirings(app, urgent.id))[0].results[0].runId!))!.input);
    expect(urgentInput.lark).toEqual({ chats: ["oc_alerts"], draft: false, urgent: true });
    expect(urgentInput.task).toMatch(/这条规则允许加急/);
    expect(urgentInput.task).not.toMatch(/only_to/);

    // A missing spec fails that action only; the firing is still logged.
    const broken = await saveRule(app, { name: "缺档案", description: "x", enabled: true, conditions: { field: "chat.name", op: "contains", value: "报警" }, judge: "code", actions: [{ type: "agent", spec: "ghost", task: "", ownTopic: false, reply: "none" }, { type: "notify", urgent: false }] });
    await dispatchRuleEvent(app, msg({ id: "om_12" }));
    expect((await listFirings(app, broken.id))[0].results.map((x) => x.ok)).toEqual([false, true]);
    app.db.close();
  });

  it("checks rules before saving them, keeps a schedule for timed rules, and tries a rule on captured messages", async () => {
    const app = await testApp();
    await expect(() => saveRule(app, { name: "x", description: "x", judge: "code", conditions: null, actions: [{ type: "notify", urgent: false }] })).rejects.toThrow(/需要条件/);
    await expect(() => saveRule(app, { name: "x", description: "x", trigger: { event: "schedule", once: "event" }, judge: "code", conditions: null, actions: [{ type: "notify", urgent: false }] })).rejects.toThrow(/cron/);
    await expect(() => saveRule(app, { name: "x", description: "x", trigger: { event: "schedule", once: "event", cron: "0 9 * * *" }, judge: "code", conditions: null, actions: [{ type: "invite-bot" }] })).rejects.toThrow(/定时规则/);
    const timed = await saveRule(app, { name: "每早", description: "每天早上看发布群", enabled: true, trigger: { event: "schedule", once: "event", cron: "0 9 * * *" }, judge: "code", conditions: null, actions: [{ type: "notify", urgent: false }] });
    expect(await one(app.db, "select 1 from schedules where id = ? and kind = 'rule'", `rule:${timed.id}`)).toBeTruthy();
    await deleteRule(app, timed.id);
    expect(await one(app.db, "select 1 from schedules where id = ?", `rule:${timed.id}`)).toBeUndefined();

    // Captured messages: two in the alert chat, one elsewhere.
    await run(app.db, "insert into lark_cursors(chat_id, name, chat_mode, last_time, last_ids, updated_at) values('oc_alerts','项目 A 报警群','group',0,'[]',?), ('oc_chat','闲聊群','group',0,'[]',?)", new Date().toISOString(), new Date().toISOString());
    const ins = (id: string, chat: string, type: string, content: string) =>
      run(app.db, "insert into lark_messages(message_id, chat_id, sender_name, sender_kind, msg_type, content, create_ms, resources, reactions, mentions) values(?,?,?,?,?,?,?,?,?,?)", id, chat, "小王", "app", type, content, Date.now() - 60_000, "{}", "[]", "[]");
    await ins("om_a", "oc_alerts", "interactive", '<card title="P1 报警">CPU 高</card>');
    await ins("om_b", "oc_alerts", "text", "收到");
    await ins("om_c", "oc_chat", "interactive", '<card title="周报">本周…</card>');
    const t = await testRule(app, "owner", { name: "试", description: "报警卡片", conditions: { all: [{ field: "chat.name", op: "contains", value: "报警" }, { field: "message.cardTitle", op: "contains", value: "报警" }] }, judge: "code", actions: [{ type: "notify", urgent: false }] });
    expect(t.checked).toBe(3);
    expect(t.matches.map((m) => m.messageId)).toEqual(["om_a"]);
    // Trying fires nothing.
    expect(await all(app.db, "select 1 from rule_firings")).toHaveLength(0);
    app.db.close();
  });

  it("lets the main assistant set a rule (off until the owner enables it), not an agent spec", async () => {
    const app = await testApp();
    const main = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const, userId: "owner" };
    const r = await callTool(main, "save_rule", { description: "群里有人提到合同到期就通知我", rule: { name: "合同到期", conditions: { field: "message.text", op: "contains", value: "合同到期" }, judge: "code", actions: [{ type: "notify" }] } });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/未启用/);
    expect((await callTool(main, "list_rules", {})).text).toMatch(/合同到期.*消息内容包含 合同到期/s);
    const spec = await callTool({ ...main, spec: "helper" }, "save_rule", { description: "x", rule: { conditions: null, judge: "ai", actions: [{ type: "notify" }] } });
    expect(spec.isError).toBe(true);
    app.db.close();
  });
});

describe("rules that read the discussion", () => {
  const said = (over: Partial<Said>): Said => ({ id: "om_x", at: Date.now(), who: "小张", kind: "user", text: "", parentId: null, topicId: "omt_t", ...over });
  const valueChat = { id: "oc_q", name: "项目 A 值班群", kind: "group" as const };
  const inTopic = (id: string, over: Partial<RuleEvent["message"]> = {}, sender: RuleEvent["sender"] = { name: "小王", kind: "user" }) =>
    msg({ id, topicId: "omt_t", type: "text", text: "@本人 这个接口 500 了", mentionsOwner: true, ...over }, valueChat, sender);
  const agentRuns = (app: Awaited<ReturnType<typeof testApp>>) =>
    all<{ id: string; input: string; lane: string | null; not_before: string | null }>(app.db, "select id, input, lane, not_before from runs where kind = 'agent' order by created_at, rowid");

  it("waits, then skips when the owner is already in the discussion or someone answered", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "oncall-helper", description: "值班答疑", prompt: "答疑。" }, "user");
    const r = await saveRule(app, {
      name: "值班没人理",
      description: "值班群里有人 @ 我，10 分钟没人回、我也没在跟，就交给 oncall-helper 静默排查",
      enabled: true,
      trigger: { event: "message", once: "event", waitMinutes: 10, unless: ["owner-engaged", "answered"] },
      conditions: { field: "message.mentionsOwner", op: "is", value: true },
      judge: "code",
      actions: [{ type: "agent", spec: "oncall-helper", task: "先查文档和历史", ownTopic: false, reply: "silent" }],
    });
    await dispatchRuleEvent(app, inTopic("om_1"));
    // Nothing yet: a check is queued for ten minutes later.
    const waiting = (await one<{ input: string; not_before: string }>(app.db, "select input, not_before from runs where kind = 'rule-fire'"))!;
    expect(Date.parse(waiting.not_before) - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(await agentRuns(app)).toHaveLength(0);
    const { event, key } = JSON.parse(waiting.input);

    // Someone answered in the topic meanwhile: skipped, logged, not counted.
    setDiscussionForTests(async () => [said({ id: "om_1", who: "小王", text: "@本人 这个接口 500 了", at: Date.now() - 60_000 }), said({ id: "om_2", who: "小李", text: "我看下，是发布导致的", at: Date.now() })]);
    expect((await fireAfterWait(app, r.id, key, event)).summary).toMatch(/已经有人回复/);
    expect((await listFirings(app, r.id))[0].results[0]).toMatchObject({ action: "skip" });
    expect((await getRule(app, r.id)).hits).toBe(0);

    // The owner is talking in the topic: skipped too.
    setDiscussionForTests(async () => [said({ id: "om_0", who: "我", kind: "owner", text: "我先看", at: Date.now() - 120_000 }), said({ id: "om_1", who: "小王", at: Date.now() - 60_000 })]);
    expect((await fireAfterWait(app, r.id, key, event)).summary).toMatch(/本人已经在这段讨论里/);

    // Nobody responded: the agent investigates silently, with the discussion in its task.
    setDiscussionForTests(async () => [said({ id: "om_1", who: "小王", text: "@本人 这个接口 500 了", at: Date.now() - 60_000 })]);
    await fireAfterWait(app, r.id, key, event);
    const [a] = await agentRuns(app);
    const input = JSON.parse(a.input);
    expect(input).toMatchObject({ spec: "oncall-helper", silent: { chatId: "oc_q", messageId: "om_1", topicId: "omt_t" }, lark: { chats: ["oc_q"], draft: false } });
    expect(input.threadId).toBeUndefined();
    expect(input.replyAt).toBeUndefined();
    expect(input.task).toContain("→ [");
    expect(input.task).toContain("这个接口 500 了");
    expect(input.task).toContain("先查文档和历史");
    expect((await getRule(app, r.id)).hits).toBe(1);
    setDiscussionForTests(null);
    app.db.close();
  });

  it("follows a topic its silent agent spoke in until the owner steps in", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "oncall-helper", description: "值班答疑", prompt: "答疑。" }, "user");
    const r = await saveRule(app, {
      name: "值班",
      description: "值班群 @ 我时静默排查",
      enabled: true,
      trigger: { event: "message", once: "event", waitMinutes: 0, unless: ["owner-engaged"] },
      conditions: { field: "message.mentionsOwner", op: "is", value: true },
      judge: "code",
      actions: [{ type: "agent", spec: "oncall-helper", task: "", ownTopic: false, reply: "silent" }],
    });
    setDiscussionForTests(async () => []);
    await dispatchRuleEvent(app, inTopic("om_1"));
    const first = (await agentRuns(app))[0];
    // The agent asks in the topic for what it is missing: posting there makes it follow the topic.
    const calls: any[] = [];
    setLarkClient({ im: { message: { get: async () => ({ code: 0, data: { items: [{ chat_id: "oc_q" }] } }), reply: async (args: any) => (calls.push(args), { code: 0, data: { message_id: "om_bot", thread_id: "omt_t" } }) } } });
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: first.id, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: ["oc_q"] })))!;
    const sent = await callTool(ctx, "lark_send", { reply_to: "om_1", in_thread: true, text: "请贴一下报错的 trace id" });
    expect(sent.isError).toBe(false);
    expect(calls[0].data.reply_in_thread).toBe(true);
    expect(await followedTopic(app, "oc_q", "omt_t")).toMatchObject({ ruleId: r.id, runId: first.id, spec: "oncall-helper" });
    await run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ sessionId: "sess-1" }), first.id);

    // The reply (no @: the conditions would not match) goes back to the agent, in its session.
    await dispatchRuleEvent(app, inTopic("om_3", { text: "trace id 是 abc", mentionsOwner: false }));
    // A second reply right after does not start another pickup.
    await dispatchRuleEvent(app, inTopic("om_4", { text: "还有截图", mentionsOwner: false }));
    const runs = await agentRuns(app);
    expect(runs).toHaveLength(2);
    expect(runs[1].lane).toBe("follow:oc_q#omt_t");
    expect(Date.parse(runs[1].not_before!)).toBeGreaterThan(Date.now());
    expect(JSON.parse(runs[1].input)).toMatchObject({ resumeSessionId: "sess-1", silent: { chatId: "oc_q" } });

    // The owner speaks in the topic: it is theirs now.
    await dispatchRuleEvent(app, inTopic("om_5", { text: "我来处理", mentionsOwner: false }, { name: "我", kind: "owner" }));
    expect(await followedTopic(app, "oc_q", "omt_t")).toBeNull();
    expect(await agentRuns(app)).toHaveLength(2);
    setLarkClient(null);
    setDiscussionForTests(null);
    app.db.close();
  });

  it("opens the agent's topic without an announcement card", async () => {
    const app = await testApp();
    saveAgentSpec(app, { name: "alert-analyst", description: "分析报警", prompt: "分析报警。" }, "user");
    const r = await saveRule(app, { name: "报警", description: "报警卡片开话题分析，直接回复", enabled: true, conditions: { field: "message.type", op: "equals", value: "interactive" }, judge: "code", actions: [{ type: "agent", spec: "alert-analyst", task: "", ownTopic: true, reply: "auto" }] });
    const calls: any[] = [];
    setLarkClient({ im: { message: { reply: async (args: any) => (calls.push(args), { code: 0, data: { message_id: "om_r", thread_id: "omt_new" } }) } } });
    await dispatchRuleEvent(app, msg({ id: "om_card" }));
    expect(calls).toHaveLength(0);
    const input = JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id = ?", (await listFirings(app, r.id))[0].results[0].runId!))!.input);
    expect(input.replyAt).toEqual({ chatId: "oc_alerts", messageId: "om_card" });
    setLarkClient(null);
    app.db.close();
  });
});

describe("a rule's own AI", () => {
  it("pins backend, model and effort on the runs it starts; an unknown backend or model is refused when saving", async () => {
    const { resolve } = await import("node:path");
    const { saveProbe } = await import("../../../src/loops/improve/probe.ts");
    const { fireScheduledRule } = await import("../../../src/loops/rules/engine.ts");
    const app = await testApp();
    for (const id of ["first", "second"]) app.config.agents.profiles.push({ id, name: id, transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "echo", FAKE_LEGACY: "1" }, idleTimeoutMs: 60000, model: "m1" });
    app.config.agents.default = "first";
    for (const id of ["first", "second"]) await saveProbe(app, id, { at: new Date().toISOString(), agent: id, models: ["m1", "m2"], efforts: ["low", "high"], effortsByModel: { m1: [], m2: ["low", "high"] } });
    saveAgentSpec(app, { name: "patrol", description: "巡检", prompt: "巡检。", agent: "first" }, "user");
    const base = { name: "每周巡检", description: "每周五巡检一次", enabled: true, trigger: { event: "schedule" as const, once: "event" as const, cron: "0 2 * * 5" }, judge: "code" as const, conditions: null };
    const action = { type: "agent" as const, spec: "patrol", task: "巡检", ownTopic: false, reply: "none" as const };
    await expect(() => saveRule(app, { ...base, actions: [{ ...action, ai: { profile: "missing" } }] })).rejects.toThrow(/不可用/);
    await expect(() => saveRule(app, { ...base, actions: [{ ...action, ai: { profile: "second", model: "m9" } }] })).rejects.toThrow(/检测结果/);
    const pinned = await saveRule(app, { ...base, actions: [{ ...action, ai: { profile: "second", model: "m2", effort: "high" } }] });
    expect((await getRule(app, pinned.id)).actions[0]).toMatchObject({ ai: { profile: "second", model: "m2", effort: "high" } });
    await fireScheduledRule(app, pinned.id);
    const runId = (await listFirings(app, pinned.id))[0].results[0].runId!;
    const input = JSON.parse((await one<{ input: string }>(app.db, "select input from runs where id = ?", runId))!.input);
    expect(input.execution).toEqual({ profile: "second", model: "m2", effort: "high", source: "user", reason: "规则「每周巡检」指定" });
    // Without a pick the run carries none and the profile's own AI is used.
    const plain = await saveRule(app, { ...base, name: "另一条", actions: [action] });
    await fireScheduledRule(app, plain.id);
    const plainRun = (await listFirings(app, plain.id))[0].results[0].runId!;
    const { runScope } = await import("../../../src/kernel/agent/run/profiles.ts");
    const plainInput = (await getRun(app, plainRun)).input;
    expect(plainInput.execution).toBeUndefined();
    expect(runScope(app, { role: "assistant" }, "agent", plainInput)?.classId).toBe("scheduled");
    const grouped = await saveRule(app, { ...base, name: "定时检查", actions: [{ ...action, category: "alerts" }] }, "user", "owner");
    await fireScheduledRule(app, grouped.id);
    const groupedRun = (await listFirings(app, grouped.id))[0].results[0].runId!;
    const groupedInput = (await getRun(app, groupedRun)).input;
    expect(groupedInput.execution).toBeUndefined();
    expect(runScope(app, { role: "assistant" }, "agent", groupedInput)?.classId).toBe("alerts");
    // Same spec, same task, no named AI. Only the selected category constrains the second run.
    const { runRole } = await import("../../../src/kernel/agent/run/runner.ts");
    const { readAgentSpec } = await import("../../../src/kernel/agent/prompt/specs.ts");
    const { policySchema } = await import("../../../src/kernel/agent/ai/ai-policy-schema.ts");
    const fixed = { use: ["ai:second"], strict: true, order: "fixed" };
    app.config.agents.policy = policySchema.parse({ classes: { agents: fixed, alerts: fixed, background: fixed } });
    app.baseUrl = "http://127.0.0.1:1";
    const execute = (runId: string) => runRole(app, { role: "assistant", spec: readAgentSpec(app, action.spec), choose: "rules",
      task: action.task, userId: "owner", spaceId: "personal", runId, requiredTools: [] });
    expect((await execute(plainRun)).ai.profile).toBe("first");
    expect((await execute(groupedRun)).ai.profile).toBe("second");
    app.db.close();
  });
});
