import { testLarkConfig } from "../../helpers.ts";
import { expect, it } from "vitest";
import { cancelRun, createRun, getRun, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { OWNER } from "../../../src/core/users.ts";
import { queueMention } from "../../../src/adapters/channels/lark/messages/lark-mentions.ts";
import { type MentionInfo } from "../../../src/loops/mentions/mentions.ts";
import { type LarkMessage } from "../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { draftMentionReply } from "../../../src/loops/mentions/mention-reply.ts";
import { mentionLinks } from "../../../src/loops/mentions/mention-card.ts";
import { attachRuleReturns, returnFromRule } from "../../../src/loops/mentions/rule-return.ts";
import { notificationCard } from "../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { askCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { answerAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import { forgetChatBots } from "../../../src/adapters/channels/lark/identity/forward-group.ts";
import { deleteRule, endJudging, recordFiring, ruleClaim, saveRule, startJudging } from "../../../src/loops/rules/store.ts";
import { routeWatchedMessages } from "../../../src/adapters/channels/lark/messages/lark-watch.ts";
import { trackProblem } from "../../../src/loops/intake/listen-problems.ts";
import type { MentionFixture } from "./mention-fixture.ts";

export function registerHandlingCases(fixture: MentionFixture) {
  const { app, decision, useDecision, bot, sent, msg, store, group, handlingOf, notBefore, waitingOn, mentionIdsFor, notifiedBy, reminded, handling, ruleEvent } = fixture;

  it("after the handling it follows the matter: new messages there are screened and come back to the same handling until it is closed", async () => {
    useDecision(true);
    decision.action = "handle";
    decision.progress = 0.9;
    app.config.agents.default = "handle-track";
    const m = msg("员工号解绑不了，提示还有关系", { thread_id: "omt_p1" });
    await store([m]);
    const h = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id)).id);
    expect(h.input.task).toContain("用 track_problem 记下它现在的状态");
    await waitForRun(app, h.id);
    type P = { id: string; context_id: string; state: string; awaiting: string; run_id: string; recheck_at: string | null; conclusion: string };
    const problem = async () => (await one<P>(app.db, "select * from listen_problems where chat_id = 'oc_team' and topic_id = 'omt_p1'"))!;
    expect(await problem()).toMatchObject({ context_id: "listen_default", state: "waiting", awaiting: "值班同学清理残留关系", run_id: h.id });
    expect((await problem()).recheck_at).toBeTruthy();

    // Someone else answers in the topic without @-ing the owner: one follow-up, a while later.
    const route = (x: LarkMessage) => routeWatchedMessages(app, "oc_team", "项目 A 讨论群", [{ id: x.message_id, time: x.create_time, sender: x.sender!.name!, senderId: x.sender!.id, text: String(x.content), topicId: x.thread_id ?? undefined }]);
    const queued = () => all<{ id: string; not_before: string | null }>(app.db, "select id, not_before from runs where kind = 'problem-follow' and status = 'queued'");
    const li = { id: "ou_li", name: "小李", sender_type: "user" };
    const ack = msg("收到，我看下", { thread_id: "omt_p1", sender: li, mentions: [], create_time: String(Date.now() + 1000) });
    await store([ack]);
    await route(ack);
    await route(ack);
    expect(await queued()).toHaveLength(1);
    expect(Date.parse((await queued())[0].not_before!)).toBeGreaterThan(Date.now() + 5 * 60_000);
    // Nothing new for it (the screening says so): left alone, and not screened again.
    decision.progress = 0.1;
    const f1 = (await queued())[0].id;
    await run(app.db, "update runs set not_before = null where id = ?", f1);
    const skipped = await waitForRun(app, f1);
    expect(skipped.quiet).toBe(true);
    expect(skipped.output.summary).toContain("没有给这个问题带来要做的");
    await route(ack);
    expect(await queued()).toHaveLength(0);

    // Something new: back to the same handling, with what it noted last time; it closes the matter.
    decision.progress = 0.9;
    const done = msg("清理好了，你再试试", { thread_id: "omt_p1", sender: li, mentions: [], create_time: String(Date.now() + 2000) });
    await store([done]);
    await route(done);
    const f2 = (await queued())[0].id;
    await run(app.db, "update runs set not_before = null where id = ?", f2);
    const looked = await waitForRun(app, f2);
    const next = await getRun(app, String(looked.output.handleRun));
    expect(next.input.resumeFromRun).toBe(h.id);
    expect(next.input.task).toContain("你在跟的问题有了动静");
    expect(next.input.task).toContain("在等：值班同学清理残留关系");
    expect(next.input.task).toContain("清理好了，你再试试");
    await waitForRun(app, next.id);
    expect(await problem()).toMatchObject({ state: "closed", conclusion: "值班同学清理完，小王确认能解绑了", recheck_at: null });
    // Closed: later talk there is not followed.
    const after = msg("谢谢", { thread_id: "omt_p1", sender: li, mentions: [], create_time: String(Date.now() + 3000) });
    await store([after]);
    await route(after);
    expect(await queued()).toHaveLength(0);
    app.config.agents.default = "handle";
  }, 120000);

  it("a problem about a whole chat: later @s of the person who asked join it; someone else's are triaged", async () => {
    useDecision(true);
    decision.action = "handle";
    app.config.agents.default = "handle";
    const side = { id: "oc_side", name: "示例群", kind: "group" as const };
    const first = await handling({ chatId: "oc_side", chatName: "示例群" });
    await trackProblem(app, first, { title: "小王的退款单对不上", state: "waiting", awaiting: "财务同学核对", done_when: "财务核对完，金额一致" });
    const mine = msg("@勒 补充一下，是 3 号那单", { chat_id: "oc_side" });
    await store([mine], "oc_side");
    const joined = await waitForRun(app, (await queueMention(app, side, [mine], "ou_owner"))!.id);
    expect(joined.output.joined).toBe(first);
    const calls = decision.calls;
    const other = msg("@勒 周会改到几点？", { chat_id: "oc_side", sender: { id: "ou_li", name: "小李", sender_type: "user" } });
    await store([other], "oc_side");
    const triaged = await waitForRun(app, (await queueMention(app, side, [other], "ou_owner"))!.id);
    expect(triaged.output.joined).toBeUndefined();
    expect(decision.calls).toBeGreaterThan(calls);
    if (triaged.output.handleRun) {
      expect((await getRun(app, String(triaged.output.handleRun))).input.resumeFromRun).toBeUndefined();
      await waitForRun(app, String(triaged.output.handleRun));
    }
  }, 90000);

  it("a rule that fires on the message while the triage judges it takes it", async () => {
    decision.action = "handle";
    const told = await saveRule(app, { name: "被 @ 就通知", description: "有人 @ 我就通知我", enabled: true, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "notify" }] });
    const m = msg("退款单 456 怎么算？", { thread_id: "omt_race" });
    await store([m]);
    // The rule fires during the triage's model call.
    const before = decision.calls;
    useDecision(true, () => dispatchRuleEvent(app, ruleEvent(m)));
    const r = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    expect(decision.calls).toBeGreaterThan(before);
    expect(r.quiet).toBe(true);
    expect(r.output.summary).toContain("分诊期间规则「被 @ 就通知」处理了");
    expect(r.output.handleRun).toBeUndefined();
    await deleteRule(app, told.id);
  }, 60000);

  it("a handler that only writes its answer: the host's title, the text without separators or a lone link to the message", async () => {
    useDecision(true);
    decision.action = "handle";
    app.config.agents.default = "handle-plain";
    const m = msg("@本人 退款按什么算？", { thread_id: "omt_plain" });
    await store([m]);
    const h = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id)).id);
    await waitForRun(app, h.id);
    const n = (await notifiedBy(h.id))!;
    expect(n.title).toBe("小王 在「项目 A 讨论群」找你");
    expect(n.body.startsWith("小王问退款口径：按未发货行算，可以直接回")).toBe(true);
    expect(n.body).not.toContain("---");
    expect(n.body).not.toContain("[原消息]");
    app.config.agents.default = "handle";
  }, 90000);

  it("a handler that still calls notify (an older Agent 档案): taken as its hand-in — one reminder, the host's title and card", async () => {
    useDecision(true);
    decision.action = "handle";
    app.config.agents.default = "handle-notify";
    const m = msg("@本人 退款按什么算？", { thread_id: "omt_notify" });
    await store([m]);
    const h = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id)).id);
    const done = await waitForRun(app, h.id);
    expect(done.status, done.error ?? "").toBe("done");
    // The tool told it how such runs hand in from now on (the fake agent says so when it did not).
    expect(String(done.output.answer)).toBe("已通知");
    const told = await all<{ title: string; body: string }>(app.db, "select title, body from notifications where json_extract(context, '$.runId') = ?", h.id);
    expect(told).toHaveLength(1);
    expect(told[0].title).toBe("小王 在「项目 A 讨论群」找你：小王问退款口径：按未发货行算，可以直接回");
    expect(told[0].body).toContain("案例页写明只退未发货的行");
    expect(told[0].body).not.toContain("[原消息]");
    expect(await mentionLinks(app, h.id)).toBeTruthy();
    app.config.agents.default = "handle";
  }, 90000);

  it("a rule that took the message and did not finish gives it back: its run failed or was cancelled, or none of its actions worked", async () => {
    useDecision(true);
    decision.action = "notify";
    attachRuleReturns(app);
    const waits = await saveRule(app, { name: "十分钟没人回就查", description: "有人 @ 我，10 分钟没人回就交给助手", enabled: true, trigger: { event: "message", once: "event", waitMinutes: 10, unless: ["answered"] }, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "agent", spec: "assistant", task: "先查", ownTopic: false, reply: "none" }] });
    const m = msg("@本人 周五下午评审，记得来", { thread_id: "omt_back" });
    await store([m]);
    await dispatchRuleEvent(app, ruleEvent(m));
    const aside = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
    expect(aside.output.summary).toContain("规则「十分钟没人回就查」在等着处理");
    expect(await notifiedBy(aside.id)).toBeUndefined();
    // The rule's run is cancelled before it did anything: the message comes back, and is handled as if no rule had it.
    const waiting = (await one<{ id: string }>(app.db, "select id from runs where kind = 'rule-fire' and status = 'queued' and json_extract(input, '$.ruleId') = ?", waits.id))!;
    await cancelRun(app, waiting.id);
    const back = (await one<{ id: string }>(app.db, "select id from runs where kind = 'mention' and json_extract(input, '$.returned.rule') = '十分钟没人回就查'"))!;
    expect(back).toBeTruthy();
    const ran = await waitForRun(app, back.id);
    expect(ran.output.triage).toMatchObject({ action: "notify" });
    expect((await reminded(back.id))!.title).toContain("小王 在「项目 A 讨论群」找你");
    // Once: the same run ending again, or another of the rule's, does not bring it back twice.
    expect(await returnFromRule(app, waiting.id)).toHaveLength(0);
    expect(await all(app.db, "select 1 from runs where kind = 'mention' and json_extract(input, '$.returned') is not null")).toHaveLength(1);
    await deleteRule(app, waits.id);

    // The rule fired and its agent's run failed: found through the firing that started the run.
    const fires = await saveRule(app, { name: "被 @ 就查", description: "有人 @ 我就交给助手查", enabled: true, conditions: { field: "message.type", op: "equals", value: "never" }, judge: "code", actions: [{ type: "notify" }] });
    const k = msg("@本人 周二下午评审，记得来", { thread_id: "omt_back3" });
    await store([k]);
    const agentRun = await createRun(app, { userId: "owner", kind: "agent", title: "规则「被 @ 就查」", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "", rule: { id: fires.id, name: fires.name } } });
    await recordFiring(app, { ruleId: fires.id, eventKey: `lark:${k.message_id}`, summary: "小王 @ 本人", judgedBy: "code", reason: "", results: [{ action: "agent", ok: true, detail: "交给主助手", runId: agentRun.id }] });
    const aside3 = await waitForRun(app, (await queueMention(app, group, [k], "ou_owner"))!.id);
    expect(aside3.output.summary).toContain("规则「被 @ 就查」处理了");
    // Still queued: nothing comes back.
    expect(await returnFromRule(app, agentRun.id)).toHaveLength(0);
    await run(app.db, "update runs set status = 'failed', error = '后端不可用' where id = ?", agentRun.id);
    const [back3] = await returnFromRule(app, agentRun.id);
    expect(back3!.input).toMatchObject({ messageIds: [k.message_id], returned: { rule: "被 @ 就查", why: "失败了" } });
    await waitForRun(app, back3!.id);
    expect(await reminded(back3!.id)).toBeTruthy();
    await deleteRule(app, fires.id);

    // Fired, but none of its actions worked: nothing was done with the message, it is not the rule's.
    const broken = await saveRule(app, { name: "被 @ 就交给助手", description: "有人 @ 我就交给助手", enabled: true, conditions: { field: "message.type", op: "equals", value: "never" }, judge: "code", actions: [{ type: "notify" }] });
    const n = msg("@本人 周一上午评审，记得来", { thread_id: "omt_back2" });
    await store([n]);
    await recordFiring(app, { ruleId: broken.id, eventKey: `lark:${n.message_id}`, summary: "小王 @ 本人", judgedBy: "code", reason: "", results: [{ action: "agent", ok: false, detail: "没有可用的后端" }] });
    expect(await ruleClaim(app, `lark:${n.message_id}`, "chat:oc_team", new Date(Date.now() - 60_000).toISOString())).toMatchObject({ failed: true });
    const own = await waitForRun(app, (await queueMention(app, group, [n], "ou_owner"))!.id);
    expect(own.output.triage).toMatchObject({ action: "notify" });
    expect(await reminded(own.id)).toBeTruthy();
    await deleteRule(app, broken.id);
  }, 120000);

  it("nothing for the owner to do now: the handling's result waits for the day's summary", async () => {
    useDecision(true);
    decision.action = "handle";
    app.config.agents.default = "handle-later";
    const m = msg("@本人 评审已经开始了，知会一下", { thread_id: "omt_later" });
    await store([m]);
    const h = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id)).id);
    await waitForRun(app, h.id);
    expect(JSON.parse((await notifiedBy(h.id))!.context)).toMatchObject({ urgency: "later", held: 1 });
    app.config.agents.default = "handle";
  }, 90000);

  it("what is the owner's to decide: a card with the choices as buttons; a choice with something after it starts the handling again, one without settles it", async () => {
    testLarkConfig(app).enabled = true;
    bot.inChat = true;
    forgetChatBots("oc_team");
    useDecision(true);
    decision.action = "handle";
    decision.progress = 0.1;
    app.config.mentions.reply.lark.group = "draft";
    app.config.agents.default = "handle-decide";
    try {
      const m = msg("@本人 辛苦把这批账号重新加白", { thread_id: "omt_decide" });
      await store([m]);
      const h = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id)).id);
      await waitForRun(app, h.id);
      const n = (await notifiedBy(h.id))!;
      expect(n.title).toBe("小王 在「项目 A 讨论群」找你，要你定：退款按未发货行算，可以直接回");
      const context = JSON.parse(n.context) as { askId: string; replyDraft?: string };
      // The reply it drafted before the owner chose is not put up for sending.
      expect(context.replyDraft).toBeUndefined();
      expect((await getRun(app, h.id)).output.mentionReply).toMatchObject({ dropped: "收到，我来加。" });
      const ask = await getAsk(app, context.askId);
      expect(ask).toMatchObject({ status: "pending", handler: "mention-decide", question: "要把这批账号加回白名单，现在加吗？", conversationId: null });
      expect(ask.options.map((o) => o.label)).toEqual(["现在加", "先不加"]);
      // The card: the text, the question, what the first choice sets off; then the buttons.
      const card = JSON.stringify(await askCard(app, ask, { title: n.title }));
      expect(card).toContain("要把这批账号加回白名单，现在加吗？");
      expect(card).toContain("给这批账号加回白名单，加完在群里回一句");
      expect(card).toContain("现在加");
      // 现在加: the handling goes on in its session with the choice; what it did is a new reminder.
      await answerAsk(app, ask.id, { choice: 0, by: OWNER });
      const next = await getRun(app, String((await getRun(app, h.id)).output.decidedRun));
      expect(next.input).toMatchObject({ resumeFromRun: h.id, decided: true, mention: { lastMessageId: m.message_id } });
      expect(String(next.input.task)).toContain("本人选了「现在加」");
      expect(String(next.input.task)).toContain("和平时一样走权限和审批");
      // As limited as before: no coding, no rules, nothing written to Feishu as the owner.
      expect((next.input.assistantScope as { denyTools: string[] }).denyTools).toEqual(expect.arrayContaining(["delegate_code", "save_rule", "lark_write"]));
      await waitForRun(app, next.id);
      expect((await notifiedBy(next.id))!.title).toBe("小王 在「项目 A 讨论群」找你：照你定的做完了");
      expect((await notifiedBy(next.id))!.body).toContain("做完了：现在加");

      // 先不加: nothing for the assistant to do, no run.
      const m2 = msg("@本人 另一批账号也加白", { thread_id: "omt_decide2" });
      await store([m2]);
      const h2 = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m2], "ou_owner"))!.id)).id);
      await waitForRun(app, h2.id);
      const ask2 = await getAsk(app, JSON.parse((await notifiedBy(h2.id))!.context).askId);
      await answerAsk(app, ask2.id, { choice: 1, by: OWNER });
      expect((await getRun(app, h2.id)).output.decidedRun).toBeUndefined();
      expect((await getAsk(app, ask2.id)).status).toBe("answered");
      // The owner's own words instead of a choice: the handling goes on with them.
      const m3 = msg("@本人 还有一批", { thread_id: "omt_decide3" });
      await store([m3]);
      const h3 = await handlingOf((await waitForRun(app, (await queueMention(app, group, [m3], "ou_owner"))!.id)).id);
      await waitForRun(app, h3.id);
      await answerAsk(app, JSON.parse((await notifiedBy(h3.id))!.context).askId, { text: "只加前十个", by: OWNER });
      const next3 = await getRun(app, String((await getRun(app, h3.id)).output.decidedRun));
      expect(String(next3.input.task)).toContain("回答的是：只加前十个");
      await waitForRun(app, next3.id);
    } finally {
      app.config.mentions.reply.lark.group = "off";
      app.config.agents.default = "handle";
    }
  }, 180000);

  it.each([
    ["旧做法发私聊", "legacy", "dm"],
    ["共用阶梯按默认设置发群内个人卡片", "shared", "ephemeral"],
  ] as const)("帮你回复要本人定时，%s，点选项后交给分诊选定的处理者", async (_, ladder, to) => {
    useDecision(false);
    app.config.firstLook.ladder = ladder;
    app.config.mentions.firstLook = true;
    app.config.agents.default = "look-decide";
    try {
      const m = msg("@本人 周三能上线吗 [owner]", { thread_id: `omt_fl_owner_${ladder}` });
      await store([m]);
      const ran = await waitForRun(app, (await queueMention(app, group, [m], "ou_owner"))!.id);
      const look = await waitForRun(app, String(ran.output.lookRun));
      expect(look.output).toMatchObject({ outcome: "owner", delivered: { to } });
      const n = (await notifiedBy(look.id))!;
      expect(n.title).toBe("小王 在「项目 A 讨论群」找你，要你定：周三上线要你点头");
      expect(n.body).toContain("**要你定**：快速结论 owner");
      expect(n.body).not.toContain("原消息");
      const ask = await getAsk(app, JSON.parse(n.context).askId);
      expect(ask.options.map((o) => o.label)).toEqual(["可以上", "先不上"]);
      await answerAsk(app, ask.id, { choice: 0, by: OWNER });
      const next = await getRun(app, String((await getRun(app, look.id)).output.decidedRun));
      expect(next.kind).toBe("agent");
      expect(next.input.resumeFromRun).toBeUndefined();
      expect(String(next.input.task)).toContain("本人选了「可以上」");
      expect(String(next.input.task)).toContain("# 帮你回复已经看过的");
      await waitForRun(app, next.id);
    } finally {
      app.config.mentions.firstLook = false;
      app.config.agents.default = "handle";
    }
  }, 120000);

  it("found ahead of the rules (the search for @s): it waits for the chat's own read; a rule that takes the message while a handling looks into it silences the handling", async () => {
    useDecision(true);
    decision.action = "handle";
    const m = msg("@本人 这三个合并请求帮忙评审", { thread_id: "omt_ahead" });
    await store([m]);
    // The search found it first; the chat's read wakes it, but judging can still hold it.
    const first = (await queueMention(app, group, [m], "ou_owner", { ahead: true }))!;
    const aheadDeadline = await waitingOn(first.id, "ahead", 4);
    const key = `lark:${m.message_id}`;
    const calls = decision.calls;
    startJudging(key);
    try {
      expect(await queueMention(app, group, [m], "ou_owner")).toBeNull();
      expect(await notBefore(first.id)).toBeLessThan(aheadDeadline);
      expect(await waitingOn(first.id, "rules", 8)).toBe(aheadDeadline + 4 * 60_000);
      expect(decision.calls).toBe(calls);
      expect(await mentionIdsFor(m.message_id)).toEqual([first.id]);
    } finally {
      await endJudging(app, key);
    }
    const triaged = await waitForRun(app, first.id);
    const h = await handlingOf(triaged.id);
    // A rule fires on the message before the handling ends: the handling tells the owner nothing.
    const rule = await saveRule(app, { name: "请我评审就开始评审", description: "有人 @ 我评审就开始", enabled: true, conditions: { field: "message.mentionsOwner", op: "is", value: true }, judge: "code", actions: [{ type: "notify" }] });
    await dispatchRuleEvent(app, ruleEvent(m));
    const done = await waitForRun(app, h.id);
    expect(done.quiet).toBe(true);
    expect(await notifiedBy(h.id)).toBeUndefined();
    expect(await one(app.db, "select reason from handled_messages where channel = 'yield:mention' and message_id = ?", m.message_id)).toBeTruthy();
    await deleteRule(app, rule.id);
  }, 120000);

  it("the reminder's card opens the message itself in Feishu; one with a reply to send carries it as a link", async () => {
    const m = msg("@本人 这周能上线吗？", { thread_id: "omt_card" });
    await store([m]);
    await run(app.db, "update lark_messages set position = 42 where message_id = ?", m.message_id);
    const line = (await one<{ source_id: string; line: number }>(app.db, "select source_id, line from lark_message_lines where message_id = ?", m.message_id))!;
    const ref = `src:${line.source_id}#L${line.line}`;
    const mention: MentionInfo = { from: "r_x", chatId: "oc_team", chatName: "项目 A 讨论群", chatKind: "group", topicId: null, messageIds: [m.message_id], lastMessageId: m.message_id, senderId: "ou_wang", senderName: "小王", refs: [ref], reply: "draft", urgency: "normal", what: "问上线时间" };
    const id = (await createRun(app, { userId: "owner", kind: "agent", title: "试卡片", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "", mention } })).id;
    const links = (await mentionLinks(app, id))!;
    expect(links.origin).toBe("https://applink.feishu.cn/client/chat/open?openChatId=oc_team&position=42");
    const n = await notify(app, { userId: "owner", title: "小王 在「项目 A 讨论群」找你：问上线时间", body: "周四下午能上。", runId: id, link: `#/runs/${id}` }, { push: false });
    const card = JSON.stringify(await notificationCard(app, n));
    expect(card).toContain("打开原消息");
    expect(card).toContain("openChatId=oc_team&position=42");
    expect(card).not.toContain("打开链接");
    // A notification of any other run keeps the usual card.
    const other = (await createRun(app, { userId: "owner", kind: "agent", title: "别的", notBefore: new Date(Date.now() + 10 * 86400_000).toISOString(), input: { spec: "assistant", task: "" } })).id;
    expect(JSON.stringify(await notificationCard(app, await notify(app, { userId: "owner", title: "别的事", body: "…", runId: other }, { push: false })))).not.toContain("打开原消息");
    // The draft card: the same link, apart from its buttons.
    testLarkConfig(app).enabled = true;
    await run(app.db, "insert into kv(key,value) values('lark_owner_chat','oc_owner') on conflict(key) do update set value = excluded.value");
    await draftMentionReply(app, id, mention, "周四下午可以上线。", { title: "小王 在「项目 A 讨论群」找你：问上线时间", markdown: "周四下午能上。" }, { chatId: "oc_owner" });
    expect(sent.at(-1)!.content).toContain("打开原消息 →");
  });

  it("the same chat messages are not notified about twice; a new state replaces the old one", async () => {
    const m = msg("@勒 这周能上线吗？");
    const s = await store([m]);
    const line = (await one<{ line: number }>(app.db, "select line from lark_message_lines where message_id = ?", m.message_id))!.line;
    const ref = `src:${s.id}#L${line}`;
    const first = await notify(app, { userId: "owner", title: "小王问上线时间", body: "…", sourceRefs: [ref] });
    await expect(() => notify(app, { userId: "owner", title: "小王追问上线", body: "…", sourceRefs: [ref] })).rejects.toThrow(/已经提醒过本人/);
    expect((await notify(app, { userId: "owner", title: "小王问上线时间：周四可上", body: "…", sourceRefs: [ref], replaces: first.id })).replaces).toBe(first.id);
    await notify(app, { userId: "owner", title: "同步完成", body: "…" });
    await notify(app, { userId: "owner", title: "同步完成", body: "…" });
  });
}
