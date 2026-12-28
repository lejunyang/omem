import { afterEach, describe, expect, it, vi } from "vitest";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { deliverFirst, type FirstLookInput } from "../../../src/kernel/agent/first-look/first-look.ts";
import { queryPlan } from "../../db-backends.ts";
import { all, run } from "../../../src/core/db.ts";
import { getContext, saveContext } from "../../../src/loops/intake/listen.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { saveSituation } from "../../../src/loops/situations/settings.ts";
import { closeDueSituations, endSituationSignal, finishSituation, listSituations, requireInstance, routeSituation, startSituation, touchSituation } from "../../../src/loops/situations/instances.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";

vi.mock("../../../src/kernel/agent/session/inbox.ts", () => ({ receive: vi.fn(async (app, input) => ({ runId: (await createRun(app, { kind: "ask", title: "测试处理", userId: input.userId, lane: input.conversationId, spaceId: "personal", input: { conversationId: input.conversationId } })).id })) }));
vi.mock("../../../src/kernel/asks/decision.ts", () => ({ decide: vi.fn(), decisionReady: vi.fn(() => false) }));
import { decide, decisionReady } from "../../../src/kernel/asks/decision.ts";

afterEach(() => vi.clearAllMocks());
const event = (id: string, chat = "oc_demo"): RuleEvent => ({ key: id, kind: "message", at: new Date().toISOString(), via: "test", chat: { id: chat, name: "项目 A", kind: "group" }, sender: { id: "ou_demo", kind: "user", name: "小王" }, message: { id, text: "新问题", type: "text", mentionsOwner: false, mentionsBot: false } });
const make = async (app: Awaited<ReturnType<typeof testApp>>, knobs = {}) => (await saveSituation(app, "owner", { name: "项目 A 跟进", note: "调查问题", rule: { trigger: { event: "message", once: "event", waitMinutes: 0, unless: [] }, judge: "code", conditions: { field: "message.text", op: "contains", value: "问题" } }, knobs: { batchMinutes: 0, ...knobs } })).context;

describe("持续跟进每条规则的窗口和按群分次", () => {
  it.each([
    ["旧做法单列“只记不发”", "legacy", null],
    ["共用阶梯记录“只记不发”结论", "shared", "answered"],
  ] as const)("%s，持续跟进的快看按最后的判断记账", async (_, ladder, shadowVerdict) => {
    const app = await testApp();
    app.config.firstLook.ladder = ladder;
    testLarkConfig(app).ownerOpenId = "ou_demo";
    const send = vi.fn(async () => ({ code: 0, data: { message_id: "om_card" } }));
    setLarkClient({ im: { message: { create: send } } } as never);
    try {
      const c = await make(app);
      const verdicts = (id: string) => all(app.db, "select actor,verdict from handled_messages where message_id=? and channel like 'handled:%'", id);
      await routeSituation(app, c, event("start"), "rule");
      const [i] = await listSituations(app, "owner", { contextId: c.id });
      vi.mocked(decide).mockResolvedValueOnce({ choice: i.id, by: "fake", probabilities: {}, confidence: null });
      await routeSituation(app, c, event("merge"), "rule");
      vi.mocked(decide).mockResolvedValueOnce({ choice: "unrelated", by: "fake", probabilities: {}, confidence: null });
      await routeSituation(app, c, event("unrelated"), "rule");
      for (const id of ["start", "merge"]) expect(await verdicts(id)).toEqual([{ actor: "situation", verdict: null }]);
      expect(await verdicts("unrelated")).toEqual([{ actor: "situation", verdict: "quiet" }]);

      for (const id of ["quiet", "answered", "escalate", "owner", "shadow"] as const) {
        if (id === "shadow") await saveContext(app, { id: c.id, kind: "situation", knobs: { reply: "shadow" } });
        const input: FirstLookInput = {
          source: "situation", userId: i.userId, chat: event(id).chat, brief: c.name, probes: [], to: "dm", direct: false,
          messages: [{ id, text: "何时验收", sender: "小王", at: event(id).at }],
          situation: { instanceId: i.id, contextId: c.id, name: c.name, text: "项目 A", event: event(id) },
        };
        const look = await createRun(app, { kind: "first-look", title: c.name, input, userId: i.userId });
        await deliverFirst(app, look, input, input.messages, { outcome: id === "shadow" ? "answered" : id, text: "周一验收", by: "model" });
        expect(await verdicts(id)).toEqual([{ actor: "situation", verdict: id === "shadow" ? shadowVerdict : id }]);
      }
      expect(send).toHaveBeenCalledTimes(3);
    } finally {
      setLarkClient(null);
      app.db.close();
    }
  });

  it("默认值保持 3、12、4 小时；新开与续信号使用规则时长", async () => {
    const app = await testApp();
    const c = await make(app);
    expect(c.knobs).toMatchObject({ maxActive: 3, maxPerDay: 12, windowMinutes: 240 });
    const { instance } = await startSituation(app, "owner", c.id, "默认一次");
    expect(Date.parse(instance.windowUntil) - Date.parse(instance.startedAt)).toBe(240 * 60_000);
    await saveContext(app, { id: c.id, kind: "situation", knobs: { windowMinutes: 3 * 24 * 60 } });
    const at = Date.now();
    await touchSituation(app, instance, at);
    expect((await requireInstance(app, "owner", instance.id)).windowUntil).toBe(new Date(at + 3 * 86400_000).toISOString());
    app.db.close();
  });

  it("各规则的并发与每天次数独立；硬顶和非法时长在保存边界拒绝", async () => {
    const app = await testApp();
    const c = await make(app, { maxActive: 1, maxPerDay: 2 });
    const a = await startSituation(app, "owner", c.id, "第一张");
    await expect(startSituation(app, "owner", c.id, "第二张")).rejects.toThrow(/同时/);
    await finishSituation(app, "owner", a.instance.id);
    const b = await startSituation(app, "owner", c.id, "第二张");
    await finishSituation(app, "owner", b.instance.id);
    await expect(startSituation(app, "owner", c.id, "第三张")).rejects.toThrow(/今天/);
    const other = await make(app, { maxActive: 10, maxPerDay: 20 });
    await expect(startSituation(app, "owner", other.id, "另一类")).resolves.toBeTruthy();
    for (const knobs of [{ maxActive: 51 }, { maxPerDay: 101 }, { windowMinutes: 0 }, { windowMinutes: 0.5 }, { windowMinutes: 43201 }]) {
      await expect(() => saveContext(app, { id: c.id, kind: "situation", knobs })).rejects.toThrow();
    }
    app.db.close();
  });

  it("同群两条信号并入一次，不同群新开，不调用决策模型且查询使用部分索引", async () => {
    const app = await testApp();
    const c = await make(app, { instanceKey: "chat", reply: "auto", maxActive: 10 });
    await routeSituation(app, c, event("first"), "rule");
    const [first] = await listSituations(app, "owner", { contextId: c.id });
    expect(first.chatId).toBe("oc_demo");
    await run(app.db, "update situation_instances set window_until=? where id=?", "2000-01-01T00:00:00.000Z", first.id);
    await routeSituation(app, c, event("next"), "rule");
    await routeSituation(app, c, event("other", "oc_other"), "rule");
    expect(await listSituations(app, "owner", { contextId: c.id })).toHaveLength(2);
    expect(await all(app.db, "select instance_id from situation_seen where context_id=? and key in ('lark:first','lark:next')", c.id)).toEqual([{ instance_id: first.id }, { instance_id: first.id }]);
    expect(decide).not.toHaveBeenCalled();
    const plan = await queryPlan(app.db, "select id from situation_instances where chat_id=? and context_id=? and status='active' and chat_id is not null order by started_at desc limit 1", ["oc_demo", c.id], ["situation_active_chat"]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain("situation_active_chat");
    app.db.close();
  });

  it("结束卡片和群变化只排收尾，未命中开始条件也生效，重复信号不重排", async () => {
    const app = await testApp();
    const c = await make(app, { instanceKey: "chat", endWhen: { any: [{ field: "message.cardTitle", op: "contains", value: "已解决" }, { field: "chat.event", op: "equals", value: "disbanded" }] } });
    await routeSituation(app, c, event("start"), "rule");
    const [i] = await listSituations(app, "owner", { contextId: c.id });
    const { dispatchRuleEvent } = await import("../../../src/loops/rules/engine.ts");
    const done = event("done");
    done.message!.text = "处理结束";
    done.message!.cardTitle = "已解决";
    await dispatchRuleEvent(app, done);
    const closing = (await requireInstance(app, "owner", i.id)).closingRun;
    expect(closing).toBeTruthy();
    await endSituationSignal(app, done);
    expect((await requireInstance(app, "owner", i.id)).closingRun).toBe(closing);
    expect(await listSituations(app, "owner", { contextId: c.id })).toHaveLength(1);
    await closeDueSituations(app, Date.now() + 180_000);
    expect((await requireInstance(app, "owner", i.id)).status).toBe("ended");
    await routeSituation(app, c, event("another", "oc_other"), "rule");
    const ended = await endSituationSignal(app, { kind: "chat-new", key: "disband", at: new Date().toISOString(), via: "test", chat: { id: "oc_other", name: "项目 A", kind: "group", event: "disbanded" } });
    expect(ended.has(c.id)).toBe(true);
    app.db.close();
  });

  it("安静期限只被真人推进，机器人不影响；定时检查走索引并保留原窗口收尾", async () => {
    const app = await testApp();
    const c = await make(app, { instanceKey: "chat", quietDays: 2, windowMinutes: 10 * 1440 });
    await routeSituation(app, c, event("start"), "rule");
    const [i] = await listSituations(app, "owner", { contextId: c.id });
    const at = Date.now();
    const add = (id: string, kind: string, ms: number) => run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values(?,?,?,?,?)", id, "oc_demo", kind, "回复", ms);
    await add("human", "user", at + 86400_000);
    await add("robot", "bot", at + 2 * 86400_000);
    await closeDueSituations(app, at + 2.5 * 86400_000);
    expect((await requireInstance(app, "owner", i.id)).closingRun).toBeNull();
    await closeDueSituations(app, at + 3.1 * 86400_000);
    expect((await requireInstance(app, "owner", i.id)).closingRun).toBeTruthy();
    const plan = await queryPlan(app.db, "select id from situation_instances where status='active' and user_id=? and quiet_until is not null and quiet_until<=? order by quiet_until limit 30", ["owner", new Date(at).toISOString()], ["situation_quiet_due"]);
    if (plan.sqlite !== null) expect(plan.sqlite).toContain("situation_quiet_due");
    app.db.close();
  });

  it("定时检查排队期间有真人说话，重读期限后不提前收尾", async () => {
    const app = await testApp();
    const c = await make(app, { instanceKey: "chat", quietDays: 2, windowMinutes: 10 * 1440 });
    await routeSituation(app, c, event("start"), "rule");
    const [i] = await listSituations(app, "owner", { contextId: c.id });
    const at = Date.now();
    await run(app.db, "update situation_instances set quiet_until=? where id=?", new Date(at - 1000).toISOString(), i.id);
    const { receive } = await import("../../../src/kernel/agent/session/inbox.ts");
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(receive).mockImplementationOnce(async () => { entered(); await held; return { runId: null } as never; });
    const routing = routeSituation(app, c, event("next"), "rule");
    await waiting;
    const closing = closeDueSituations(app, at);
    await run(app.db, "insert into lark_messages(message_id,chat_id,sender_kind,content,create_ms) values('human-during-check','oc_demo','user','我来查',?)", at);
    release();
    await Promise.all([routing, closing]);
    expect((await requireInstance(app, "owner", i.id)).closingRun).toBeNull();
    expect((await requireInstance(app, "owner", i.id)).quietUntil).toBe(new Date(at + 2 * 86400_000).toISOString());
    app.db.close();
  });

  it("未开启按群分次时保留决策归属且不自动绑定", async () => {
    const app = await testApp();
    const c = await make(app);
    await routeSituation(app, c, event("first"), "rule");
    const [first] = await listSituations(app, "owner", { contextId: c.id });
    expect(first.chatId).toBeNull();
    vi.mocked(decide).mockResolvedValueOnce({ choice: first.id } as never);
    await routeSituation(app, (await getContext(app, c.id))!, event("next"), "rule");
    expect(decide).toHaveBeenCalledTimes(1);
    expect(await listSituations(app, "owner", { contextId: c.id })).toHaveLength(1);
    app.db.close();
  });

  it("归属判断失败默认跳过，选 run 开新一回，没配模型时仍并入最近一回", async () => {
    const app = await testApp();
    const c = await make(app);
    await routeSituation(app, c, event("first"), "rule");
    vi.mocked(decide).mockRejectedValueOnce(new Error("决策模型超时"));
    expect((await routeSituation(app, c, event("failed"), "rule")).detail).toBe("和正在进行的各次跟进都不相关");
    expect(await listSituations(app, "owner", { contextId: c.id })).toHaveLength(1);
    app.config.ai.decision.tasks = { situation: { onNoJudge: "run" } };
    vi.mocked(decide).mockRejectedValueOnce(new Error("决策模型超时"));
    expect((await routeSituation(app, c, event("new"), "rule")).detail).toContain("开始一次跟进");
    const rounds = await listSituations(app, "owner", { contextId: c.id });
    expect(rounds).toHaveLength(2);
    vi.mocked(decide).mockResolvedValueOnce(null);
    expect((await routeSituation(app, c, event("absent"), "rule")).detail).toContain(`并入正在进行的跟进 ${rounds[0].id}`);
    vi.mocked(decisionReady).mockResolvedValueOnce(true);
    vi.mocked(decide).mockResolvedValueOnce(null);
    expect((await routeSituation(app, c, event("no-vote"), "rule")).detail).toContain("开始一次跟进");
    app.db.close();
  });
});
