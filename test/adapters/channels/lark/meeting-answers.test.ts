import { apps, at, setup } from "./meeting-fixture.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleCardAction } from "../../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { meetingEnded, ownerJoinedMeeting, resetMeetingsForTests, setMeetingConsumerForTests, tickMeetings } from "../../../../src/adapters/channels/lark/lark-meetings.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../../../src/kernel/asks/decision.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { settleMeetingAnswersForTests } from "../../../../src/loops/intake/meeting-answers.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { saveRule } from "../../../../src/loops/rules/store.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

describe("answering in the meeting", () => {
  // Guest runs a test left unanswered: end them, so nothing waits on a closed database.
  afterEach(async () => {
    for (const app of apps) for (const r of await all<{ id: string }>(app.db, "select id from runs where kind in ('guest', 'agent') and status in ('queued', 'running')")) {
      await run(app.db, "update runs set status = 'cancelled' where id = ?", r.id);
      await app.events.emit("event", { type: "run", runId: r.id });
    }
    await settleMeetingAnswersForTests();
  });
  const tick = async (app: Awaited<ReturnType<typeof testApp>>) => { resetMeetingsForTests(); await tickMeetings(app); };
  const chat = (id: string, min: number, from: [string, string], text: string) => ({ event_id: id, activity_event_type: "chat_received", event_time: at(min), chat_received_items: [{ message_id: `c_${id}`, content: text, sender: { id: from[0], name: from[1] }, message_type: 1 }] });
  const said = (id: string, min: number, from: [string, string], text: string) => ({ event_id: id, activity_event_type: "transcript_received", event_time: at(min), transcript_received_items: [{ sentence_id: `s_${id}`, text, speaker: { id: from[0], name: from[1] } }] });
  const answerRule = (app: Awaited<ReturnType<typeof testApp>>, extra: Record<string, unknown> = {}) =>
    saveRule(app, { name: "答疑", description: "会上有人问机器人就回答", enabled: true, trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: true, answer: true, answerBy: "guest", ...extra }] });
  const guestRuns = async (app: Awaited<ReturnType<typeof testApp>>) => (await all<{ id: string; input: string }>(app.db, "select id, input from runs where kind = 'guest' order by rowid")).map((r) => ({ id: r.id, ...JSON.parse(r.input) }));
  async function finish(app: Awaited<ReturnType<typeof testApp>>, runId: string, output: Record<string, unknown>) {
    await run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify(output), runId);
    await app.events.emit("event", { type: "run", runId });
    await settleMeetingAnswersForTests();
  }
  const texts = (calls: { url: string; data?: any }[]) => calls.filter((c) => c.url.endsWith("/bots/message") && c.data.msg_type === "text").map((c) => c.data.content);

  it.each([true, false])("关闭关注后照常记录会议，只有独立规则继续处理答复、旁听和总结（关注计划 %s）", async watch => {
    const { app, calls, botEvents } = await setup();
    await answerRule(app, { spec: "assistant" });
    await ownerJoinedMeeting(app, { id: "m_live", no: "444444444", topic: "项目 A" });
    if (watch) {
      const { plan } = (await one<{ plan: string }>(app.db, "select plan from lark_meetings where meeting_id='m_live'"))!;
      await run(app.db, "update lark_meetings set plan=? where meeting_id='m_live'", JSON.stringify({ ...JSON.parse(plan), contextId: "ctx_a" }));
    }
    setMeetingConsumerForTests(() => ({ stop() {} }));
    botEvents.push([chat("pause", 1, ["ou_owner", "我"], "/ai 停"), said("s1", 2, ["ou_a", "小王"], "周五验收")]);
    const screen = vi.spyOn(await import("../../../../src/kernel/asks/decision-log.ts"), "decideScene").mockResolvedValue(null);
    try {
      syncModules({ modules: { disabled: ["intake"] } });
      await tick(app);
      expect(calls.filter(c => c.url.endsWith("/bots/message"))).toHaveLength(watch ? 0 : 1);
      expect(screen).toHaveBeenCalledTimes(watch ? 0 : 1);
      await meetingEnded(app, "m_live", "会议结束");
      expect((await one<{ text: string }>(app.db, "select text from sources where uri='lark:meeting:m_live'"))?.text).toContain("周五验收");
      expect(await all(app.db, "select id from runs where lane='meeting:m_live' and kind='agent'")).toHaveLength(watch ? 0 : 2);
    } finally { screen.mockRestore(); syncModules({}); }
  });

  it("a question naming the bot goes to a guest run; the answer waits on the owner's card by default", async () => {
    const { app, calls, cards, botEvents } = await setup();
    await answerRule(app);
    await ownerJoinedMeeting(app, { id: "m4", no: "444444444", topic: "周会" });
    setMeetingConsumerForTests(() => ({ stop() {} }));
    botEvents.push([chat("q1", 1, ["ou_b", "小李"], "@小助理 上次定的上线时间是哪天？"), chat("q0", 1, ["ou_a", "小王"], "大家看下文档")]);
    await tick(app);
    const [g] = await guestRuns(app);
    expect(await guestRuns(app)).toHaveLength(1);
    expect(g).toMatchObject({ chatId: "meeting:m4", senderName: "小李", text: "@小助理 上次定的上线时间是哪天？" });
    expect(g.note).toContain("200 字以内");
    expect(g.spaces).not.toContain("personal");
    // No agent of the owner's speaks: nothing went to the meeting, not even the “稍等” reaction.
    expect(calls.some((c) => c.url.endsWith("/bots/message"))).toBe(false);
    const long = `上次定的是 11 月 3 日上线，依据《发布计划》。${"补充说明。".repeat(60)}`;
    await finish(app, g.id, { verdict: "answer", reason: "", answer: long });
    expect(calls.some((c) => c.url.endsWith("/bots/message"))).toBe(false);
    const card = JSON.stringify(cards.at(-1));
    expect(card).toContain("要发这个回答吗");
    expect(card).toContain("发到会里");
    const click = (action: string) => handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: `om_card${cards.length}` }, action: { tag: "button", value: { action } } });
    const r = await click("send");
    expect(JSON.stringify(r.card)).toContain("已发到会里");
    const [sent] = texts(calls);
    expect(sent.length).toBeLessThanOrEqual(200);
    expect(sent.startsWith("上次定的是 11 月 3 日上线")).toBe(true);
    expect((await one<{ n: number }>(app.db, "select count(*) n from audit_events where action = 'lark.meeting-answer' and target = 'm4'"))!.n).toBe(1);
    // The same message seen again (batches overlap) is not asked twice.
    botEvents.push([chat("q1", 1, ["ou_b", "小李"], "@小助理 上次定的上线时间是哪天？")]);
    await tick(app);
    expect(await guestRuns(app)).toHaveLength(1);
  });

  it("auto mode posts at once after a “稍等” reaction, keeps a minute between answers and stops at the limit", async () => {
    const { app, calls, botEvents } = await setup();
    await answerRule(app, { answerMode: "auto", answerMax: 2 });
    await ownerJoinedMeeting(app, { id: "m5", no: "555555555", topic: "评审" });
    setMeetingConsumerForTests(() => ({ stop() {} }));
    botEvents.push([chat("a1", 1, ["ou_b", "小李"], "小助理 接口文档在哪？")]);
    await tick(app);
    expect(calls.find((c) => c.url.endsWith("/bots/message"))?.data).toMatchObject({ msg_type: "reaction", content: "OneSecond" });
    await finish(app, (await guestRuns(app))[0].id, { verdict: "answer", reason: "", answer: "在《接口说明》第二节。" });
    expect(texts(calls)).toEqual(["在《接口说明》第二节。"]);
    // A second question right away waits for nobody: it is skipped, and said so in the summary.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 25_000);
      botEvents.push([chat("a2", 2, ["ou_a", "小王"], "小助理 那测试环境呢？")]);
      await tick(app);
      expect(await guestRuns(app)).toHaveLength(1);
      vi.setSystemTime(Date.now() + 120_000);
      botEvents.push([chat("a3", 4, ["ou_a", "小王"], "小助理 测试环境地址是什么？")]);
      await tick(app);
      expect(await guestRuns(app)).toHaveLength(2);
      // The gatekeeper said no: nothing is posted.
      await finish(app, (await guestRuns(app))[1].id, { verdict: "refuse", reason: "打听私人信息" });
      expect(texts(calls)).toHaveLength(1);
      vi.setSystemTime(Date.now() + 120_000);
      botEvents.push([chat("a4", 6, ["ou_a", "小王"], "小助理 发布时间？")]);
      await tick(app);
      await finish(app, (await guestRuns(app))[2].id, { verdict: "answer", reason: "", answer: "周四。" });
      vi.setSystemTime(Date.now() + 120_000);
      botEvents.push([chat("a5", 8, ["ou_a", "小王"], "小助理 还有吗？")]);
      await tick(app);
      expect(await guestRuns(app)).toHaveLength(3);
    } finally { vi.useRealTimers(); }
    const { answersText } = await import("../../../../src/loops/intake/meeting-answers.ts");
    const summary = answersText((await one<{ answers: string }>(app.db, "select answers from lark_meetings where meeting_id = 'm5'"))!);
    expect(summary).toContain("离上次回答不到一分钟");
    expect(summary).toContain("门卫：拒绝");
    expect(summary).toContain("回答到上限（2 次）");
  });

  it("only the owner's questions when the rule says so; /ai 停 and /ai 继续 from the owner pause and resume", async () => {
    const { app, calls, botEvents } = await setup();
    await answerRule(app, { answerMode: "auto", answerFrom: "owner" });
    await ownerJoinedMeeting(app, { id: "m6", no: "666666666", topic: "站会" });
    setMeetingConsumerForTests(() => ({ stop() {} }));
    botEvents.push([chat("o1", 1, ["ou_b", "小李"], "小助理 上线时间？")]);
    await tick(app);
    expect(await guestRuns(app)).toHaveLength(0);
    botEvents.push([chat("o2", 2, ["ou_b", "小李"], "/ai 停"), chat("o3", 2, ["ou_owner", "我"], "/ai 停")]);
    await tick(app);
    expect(calls.filter((c) => c.url.endsWith("/bots/message")).map((c) => c.data.content)).toEqual(["OK"]);
    botEvents.push([chat("o4", 3, ["ou_owner", "我"], "小助理 上线时间？")]);
    await tick(app);
    expect(await guestRuns(app)).toHaveLength(0);
    botEvents.push([chat("o5", 4, ["ou_owner", "我"], "/ai 继续"), chat("o6", 4, ["ou_owner", "我"], "小助理 上线时间？")]);
    await tick(app);
    expect(await guestRuns(app)).toHaveLength(1);
  });

  it("spoken questions count only when the rule says so, once the sentence settles", async () => {
    const { app, botEvents } = await setup();
    await answerRule(app, { answerSpoken: true });
    await ownerJoinedMeeting(app, { id: "m7", no: "777777777", topic: "周会" });
    setMeetingConsumerForTests(() => ({ stop() {} }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      botEvents.push([said("t1", 1, ["ou_b", "小李"], "小助理帮我查")]);
      await tick(app);
      expect(await guestRuns(app)).toHaveLength(0);
      vi.setSystemTime(Date.now() + 20_000);
      botEvents.push([said("t1", 1, ["ou_b", "小李"], "小助理帮我查一下发布计划")]);
      await tick(app);
      const runs = await guestRuns(app);
      expect(runs).toHaveLength(1);
      expect(runs[0].text).toBe("小助理帮我查一下发布计划");
      expect(runs[0].note).toContain("语音转写");
    } finally { vi.useRealTimers(); }
  });

  const agentRuns = async (app: Awaited<ReturnType<typeof testApp>>, lane: string) => (await all<{ id: string; input: string; lane: string }>(app.db, "select id, input, lane from runs where kind = 'agent' and lane = ? order by rowid", lane)).map((r) => ({ id: r.id, ...JSON.parse(r.input) }));
  function withDecision(app: Awaited<ReturnType<typeof testApp>>, choice: string) {
    app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
    app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
    setKey(app.home, "d", "key-1");
    const asked: any[] = [];
    setDecisionFetchForTests((async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ answers: [{ type: "choice", name: "q", choice, probabilities: [{ value: choice, probability: 0.9 }] }] }), { status: 200 });
    }) as unknown as typeof fetch);
    return asked;
  }

  it("by default the main assistant looks it up with the owner's reach, called by name or by the rule's other words, spoken too", async () => {
    const { app, cards, botEvents } = await setup();
    await answerRule(app, { answerBy: undefined, answerNames: ["助理"], answerSpoken: true });
    await ownerJoinedMeeting(app, { id: "m8", no: "888888888", topic: "故障复盘" });
    setMeetingConsumerForTests(() => ({ stop() {} }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      botEvents.push([said("v1", 1, ["ou_b", "小李"], "助理帮我查一下支付回调为什么重试了三次")]);
      await tick(app);
      vi.setSystemTime(Date.now() + 20_000);
      botEvents.push([]);
      await tick(app);
    } finally { vi.useRealTimers(); }
    const [r] = await agentRuns(app, "meeting-answer:m8");
    expect(await guestRuns(app)).toHaveLength(0);
    expect(r).toMatchObject({ spec: "assistant", meeting: { id: "m8" }, lark: { chats: [] } });
    // The owner's whole reach (no space list), still without handing work on or changing code.
    expect(r.assistantScope.spaces).toBeUndefined();
    expect(r.assistantScope.denyTools).toContain("delegate_code");
    expect(r.denyTools).toContain("notify");
    expect(r.task).toContain("口头说");
    expect(r.task).toContain("支付回调为什么重试了三次");
    await finish(app, r.id, { answer: "回调超时设的 3 秒，下游慢时会重试，见 pay/callback.ts 的 retryPolicy。" });
    const card = JSON.stringify(cards.at(-1));
    expect(card).toContain("要发这个回答吗");
    expect(card).toContain("主助手按你的权限查的");
    expect(card).toContain("retryPolicy");
  });

  it("the decision model keeps a passing mention from starting a run; an agent that stays quiet sends nothing", async () => {
    const { app, cards, botEvents } = await setup();
    await answerRule(app, { answerBy: "assistant", answerMode: "auto" });
    const asked = withDecision(app, "ignore");
    try {
      await ownerJoinedMeeting(app, { id: "m9", no: "999999999", topic: "周会" });
      setMeetingConsumerForTests(() => ({ stop() {} }));
      botEvents.push([chat("p1", 1, ["ou_b", "小李"], "小助理今天也在会里哈")]);
      await tick(app);
      await settleMeetingAnswersForTests();
      expect(asked).toHaveLength(1);
      expect(JSON.stringify(asked[0])).toContain("小助理今天也在会里哈");
      expect(await agentRuns(app, "meeting-answer:m9")).toHaveLength(0);
    } finally { setDecisionFetchForTests(null); }
    app.config.ai.decision = { provider: "", model: "", fallback: "general", gatekeeper: true };
    botEvents.push([chat("p2", 2, ["ou_b", "小李"], "小助理 这个需求谁负责？")]);
    await tick(app);
    const [r] = await agentRuns(app, "meeting-answer:m9");
    await finish(app, r.id, { answer: "", stayQuiet: "库里查不到负责人" });
    const { answersText } = await import("../../../../src/loops/intake/meeting-answers.ts");
    const summary = answersText((await one<{ answers: string }>(app.db, "select answers from lark_meetings where meeting_id = 'm9'"))!);
    expect(summary).toContain("决策模型");
    expect(summary).toContain("助手没有回答：库里查不到负责人");
    expect(cards.filter((c) => JSON.stringify(c).includes("要发这个回答吗"))).toHaveLength(0);
  });

  it("proactive lookups: the listening agent gets the owner's reach and meeting_suggest; findings go to the owner, once each, up to the limit", async () => {
    const { app, calls, cards, botEvents } = await setup();
    await answerRule(app, { answer: false, spec: "assistant", proactive: true, proactiveMax: 2, meetingKind: "review" });
    await ownerJoinedMeeting(app, { id: "m10", no: "101010101", topic: "退款改造评审" });
    setMeetingConsumerForTests(() => ({ stop() {} }));
    botEvents.push([said("w1", 1, ["ou_a", "小王"], "现在退款是同步调银行的吧，我们改成异步")]);
    await tick(app);
    const [w] = await agentRuns(app, "meeting:m10");
    expect(w.meeting).toEqual({ id: "m10", suggest: true });
    expect(w.assistantScope.spaces).toBeUndefined();
    expect(w.task).toContain("需求评审");
    expect(w.task).toContain("meeting-assist");
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const ctx = { userId: "owner", app, runId: w.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" as const };
    const finding = { point: "退款现在是不是同步调银行", basis: "refund/service.ts 第 40 行起：先落库再投递消息队列，已经是异步的。", answer: "退款现在已经是异步的：先落库再发消息（refund/service.ts）。" };
    expect(JSON.stringify(await callTool(ctx, "meeting_suggest", finding))).toContain("第 1/2 条");
    const card = JSON.stringify(cards.at(-1));
    expect(card).toContain("会上提到的，我查了一下");
    expect(card).toContain("refund/service.ts 第 40 行起");
    expect(card).toContain("发到会里");
    expect(JSON.stringify(await callTool(ctx, "meeting_suggest", finding))).toContain("已经交过了");
    await callTool(ctx, "meeting_suggest", { ...finding, point: "老数据要不要迁移" });
    expect(JSON.stringify(await callTool(ctx, "meeting_suggest", { ...finding, point: "第三点" }))).toContain("上限");
    expect(cards.filter((c) => JSON.stringify(c).includes("会上提到的"))).toHaveLength(2);
    const r = await handleCardAction(app, { operator: { open_id: "ou_owner" }, context: { open_message_id: `om_card${cards.length - 1}` }, action: { tag: "button", value: { action: "send" } } });
    expect(JSON.stringify(r.card)).toContain("已发到会里");
    expect(texts(calls)).toEqual([finding.answer]);
    // A listening run without proactive lookups cannot hand anything in.
    const { createRun } = await import("../../../../src/kernel/agent/run/runs.ts");
    const plain = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "旁听", input: { spec: "assistant", task: "x", meeting: { id: "m10" } } });
    expect(await callTool({ ...ctx, runId: plain.id }, "meeting_suggest", finding)).toMatchObject({ isError: true });
  });
});

describe("how the listening agent paces itself", () => {
  const said = (id: string, min: number, text: string) => ({ event_id: id, activity_event_type: "transcript_received", event_time: at(min), transcript_received_items: [{ sentence_id: `s_${id}`, text, speaker: { id: "ou_a", name: "小王" } }] });
  const windows = async (app: Awaited<ReturnType<typeof testApp>>, id: string) => (await all<{ id: string; input: string }>(app.db, "select id, input from runs where lane = ? order by rowid", `meeting:${id}`)).map((r) => ({ id: r.id, ...JSON.parse(r.input) }));
  /** A meeting being listened to by a rule with these `listen*` settings, the clock at its start. */
  async function listening(id: string, listen: Record<string, unknown>) {
    const ctx = await setup();
    await saveRule(ctx.app, { name: "旁听", description: "我开会时旁听", enabled: true, trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"], confirm: false, record: false, spec: "assistant", ...listen } as never] });
    await ownerJoinedMeeting(ctx.app, { id, no: "555555555", topic: "排期会" });
    setMeetingConsumerForTests(() => ({ stop() {} }));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Number(at(0)));
    // Each look a little later than the last (the meeting is read every 20 seconds).
    const look = async (min: number, events: unknown[]) => {
      vi.setSystemTime(Number(at(min)) + 1000);
      ctx.botEvents.push(events);
      await tickMeetings(ctx.app);
    };
    const finish = (runId: string, sessionId: string, answer = "（没有输出）") => run(ctx.app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ sessionId, answer }), runId);
    return { ...ctx, look, finish };
  }
  afterEach(() => { vi.useRealTimers(); setDecisionFetchForTests(null); });

  it("looks every few minutes, sooner once enough lines came in", async () => {
    const { app, look, finish } = await listening("p1", { listenEvery: 5, listenLines: 10 });
    await look(1, [said("a1", 1, "先过一下排期")]);
    expect(await windows(app, "p1")).toHaveLength(0);
    await look(6, [said("a2", 6, "接口下周三提测")]);
    const [w1] = await windows(app, "p1");
    expect(w1.task).toContain("先过一下排期");
    expect(w1.task).toContain("接口下周三提测");
    await finish(w1.id, "sess-1");
    // Ten lines a minute later: no need to wait the five minutes.
    await look(7, Array.from({ length: 10 }, (_, i) => said(`b${i}`, 7, `第 ${i} 条`)));
    expect(await windows(app, "p1")).toHaveLength(2);
    expect((await windows(app, "p1"))[1].resumeSessionId).toBe("sess-1");
  });

  it("only after the meeting when the rule says so", async () => {
    const { app, look } = await listening("p2", { listen: "after" });
    await look(10, [said("a1", 10, "先过一下排期")]);
    await look(30, [said("a2", 30, "接口下周三提测")]);
    expect(await windows(app, "p2")).toHaveLength(0);
    await meetingEnded(app, "p2", "会议结束");
    const [final] = await windows(app, "p2");
    expect(final.task).toContain("# 会议结束");
    expect(final.meetingWindow).toBeUndefined();
  });

  it.each([undefined, "skip"] as const)("旁听预筛失败默认照常看，选 skip 留到下一段（%s）", async action => {
    const { app, look } = await listening("screen", { listenEvery: 5 });
    app.config.ai.providers = [{ id: "judge-meeting", name: "决策", kind: "openai", backends: [] }];
    app.config.ai.decision.provider = "judge-meeting";
    setKey(app.home, "judge-meeting", "example-key");
    if (action) app.config.ai.decision.tasks = { meeting: { onNoJudge: action } };
    setDecisionFetchForTests(async () => { throw new Error("决策模型超时"); });
    await look(6, [said("a1", 1, "项目 A 周五验收")]);
    if (!action) {
      expect((await windows(app, "screen"))[0].task).toContain("项目 A 周五验收");
      return;
    }
    expect(await windows(app, "screen")).toHaveLength(0);
    app.config.ai.decision.provider = "";
    await look(12, [said("a2", 12, "小王负责验收")]);
    const [w] = await windows(app, "screen");
    expect(w.task).toContain("项目 A 周五验收");
    expect(w.task).toContain("小王负责验收");
  });

  it("a stretch the pre-filter passes over goes with the next one", async () => {
    const { app, look } = await listening("p3", { listenEvery: 5 });
    app.config.ai.providers = [{ id: "d", name: "决策", kind: "openai" as never, backends: [] }];
    app.config.ai.decision = { provider: "d", model: "", fallback: "general", gatekeeper: true };
    setKey(app.home, "d", "key-1");
    const asked: string[] = [];
    let yes = 0.1;
    setDecisionFetchForTests((async (_u: string, init: RequestInit) => (asked.push(String(init.body)), new Response(JSON.stringify({ answers: [{ type: "predicate", name: "q", probability: yes }] })))) as unknown as typeof fetch);
    await look(6, [said("a1", 1, "大家等一下小李")]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("大家等一下小李");
    expect(await windows(app, "p3")).toHaveLength(0);
    expect((await one<{ agent_seq: number }>(app.db, "select agent_seq from lark_meetings where meeting_id = 'p3'"))?.agent_seq).toBe(0);
    // Not asked again until the next stretch is due.
    await look(7, [said("a2", 7, "小李到了")]);
    expect(asked).toHaveLength(1);
    yes = 0.9;
    await look(12, [said("a3", 12, "这个接口请本人周五前给结论")]);
    expect(asked).toHaveLength(2);
    const [w] = await windows(app, "p3");
    expect(w.task).toContain("大家等一下小李");
    expect(w.task).toContain("这个接口请本人周五前给结论");
    expect((await one<{ n: number }>(app.db, "select count(*) n from decisions where scene = 'meeting'"))?.n).toBe(2);
  });

  it("a new session after the rule's number of looks, given what was noted", async () => {
    const { app, look, finish } = await listening("p4", { listenEvery: 1, listenRollover: 2, listenPrefilter: false });
    await look(2, [said("a1", 1, "第一段")]);
    await finish((await windows(app, "p4"))[0].id, "sess-1", "小王说接口下周三提测，本人要联调");
    await look(4, [said("a2", 3, "第二段")]);
    expect((await windows(app, "p4"))[1].resumeSessionId).toBe("sess-1");
    await finish((await windows(app, "p4"))[1].id, "sess-1");
    await look(6, [said("a3", 5, "第三段")]);
    const third = (await windows(app, "p4"))[2];
    expect(third.resumeSessionId).toBeUndefined();
    expect(third.task).toContain("前面几段你已经记下的");
    expect(third.task).toContain("小王说接口下周三提测，本人要联调");
    await finish(third.id, "sess-2");
    await look(8, [said("a4", 7, "第四段")]);
    expect((await windows(app, "p4"))[3].resumeSessionId).toBe("sess-2");
    expect((await windows(app, "p4"))[3].task).not.toContain("前面几段你已经记下的");
  });
});

describe("permissions for meeting rules", () => {
  it("lists what lark-cli and each bot lack, with where to apply", async () => {
    const { app } = await setup();
    setLarkCliForTests(async (args) => {
      if (args[0] === "auth" && args[1] === "status") return { appId: "cli_cli", brand: "feishu", identities: { user: { available: true, openId: "ou_cli", userName: "我" } } };
      if (args[0] === "auth" && args[1] === "scopes") return { appId: "cli_cli", userScopes: ["im:message:readonly"] };
      return { ok: true, data: {} };
    });
    const { rulePermissions, permissionText } = await import("../../../../src/loops/rules/permissions.ts");
    const rule = await saveRule(app, { name: "p", description: "p", trigger: { event: "meeting" }, conditions: null, judge: "code", actions: [{ type: "meeting-bot", bots: ["main"] }] });
    const p = await rulePermissions(app, rule);
    const cli = p.issues.find((i) => i.who.includes("cli_cli"));
    expect(cli?.scopes).toEqual(["vc:meeting.meetingevent:read"]);
    expect(cli?.link).toBe("https://open.feishu.cn/app/cli_cli/auth?q=vc:meeting.meetingevent:read&op_from=openapi&token_type=user");
    expect(p.issues.some((i) => i.who === "主机器人" && i.problem.includes("App Secret"))).toBe(true);
    expect(p.notes.join("")).toContain("数据范围");
    expect(permissionText(p)).toContain("去开发者后台开通");
    // Rules that are not about meetings need nothing checked.
    expect((await rulePermissions(app, { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, actions: [], enabled: true })).issues).toEqual([]);
  });

  it("a rule about group meetings also needs the bot to see all group messages and find a meeting by its number", async () => {
    const { app } = await setup();
    setLarkCliForTests(async () => ({ ok: true, data: {} }));
    const env = testLarkConfig(app).appSecretEnv;
    process.env[env] = "secret";
    let scopes = ["vc:meeting.bot.join:write", "vc:meeting.meetingevent:read"];
    vi.stubGlobal("fetch", async (url: string) => ({
      json: async () => (String(url).includes("tenant_access_token") ? { code: 0, tenant_access_token: "t" } : { code: 0, data: { app: { scopes: scopes.map((scope) => ({ scope })) } } }),
    }));
    try {
      const { rulePermissions } = await import("../../../../src/loops/rules/permissions.ts");
      const mine = { trigger: { event: "meeting" as const, once: "event" as const, waitMinutes: 0, unless: [] }, actions: [{ type: "meeting-bot" as const, bots: ["main"], confirm: true, record: true, spec: "", task: "", answer: false, answerFrom: "all" as const, answerMode: "draft" as const, answerMax: 5, answerSpoken: false, answerBy: "assistant" as const, answerNames: [], proactive: false, proactiveMax: 5, meetingKind: "auto" as const, importShared: true, leaveWithOwner: true, listen: "window" as const, listenEvery: 5, listenLines: 60, listenPrefilter: true, listenRollover: 8 }], enabled: true };
      // Only the owner's own meetings: nothing more is asked of the bot.
      const own = await rulePermissions(app, mine);
      expect(own.issues.filter((i) => i.who.includes("cli_main"))).toEqual([]);
      const groups = { ...mine, trigger: { ...mine.trigger, meetingFrom: "both" as const } };
      const p = await rulePermissions(app, groups);
      const bot = p.issues.filter((i) => i.who.includes("cli_main"));
      expect(bot.map((i) => i.scopes)).toEqual([["im:message.group_msg"], ["vc:meeting.meetingid:read"]]);
      expect(bot[1].link).toContain("vc:meeting.meetingid:read");
      // Either scope finds the meeting.
      scopes = [...scopes, "im:message.group_msg", "vc:meeting:readonly"];
      const ok = await rulePermissions(app, groups);
      expect(ok.issues.filter((i) => i.who.includes("cli_main"))).toEqual([]);
      expect(ok.ok).toContain("主机器人：能按会议号查会议");
    } finally {
      vi.unstubAllGlobals();
      delete process.env[env];
    }
  });
});
