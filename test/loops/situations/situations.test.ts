import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp, testLarkConfig } from "../../helpers.ts";
import { agentProfileSchema, configSchema } from "../../../src/core/config.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests } from "../../../src/kernel/asks/decision.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { handleCardAction } from "../../../src/adapters/channels/lark/bot/lark-actions.ts";
import { setFirstLookBudgetForTests } from "../../../src/kernel/agent/first-look/first-look.ts";
import { saveProbe } from "../../../src/loops/rules/probes/probes.ts";
import { receive } from "../../../src/kernel/agent/session/inbox.ts";
import { createRun, getRun, listRuns, startWorker, stopWorker, waitForRun } from "../../../src/kernel/agent/run/runs.ts";
import { releaseAll } from "../../../src/kernel/agent/session/sessions.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { answerAsk } from "../../../src/kernel/asks/asks.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { findRule, saveRule } from "../../../src/loops/rules/store.ts";
import { dispatchRuleEvent } from "../../../src/loops/rules/engine.ts";
import type { RuleEvent } from "../../../src/loops/rules/types.ts";
import { addItemEvent, getItem, upsertItem } from "../../../src/context/items/store.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { addChange } from "../../../src/context/items/changes/changes.ts";
import { pendingActions } from "../../../src/context/items/pending.ts";
import { buildToday } from "../../../src/context/items/today.ts";
import { tickSituations } from "../../../src/loops/situations/awareness.ts";
import { closeDueSituations, finishSituation, listSituations, MAX_ACTIVE, MAX_PER_DAY, requireInstance, startSituation, updateSituation } from "../../../src/loops/situations/instances.ts";
import { deleteSituation, requireSituation, saveSituation, situationRuleId } from "../../../src/loops/situations/settings.ts";
import { queueSituationTeaching, proposeSituation, teachingSteps } from "../../../src/loops/situations/teaching.ts";

const app = await testApp();
const home = app.home;
const prompts = join(home, "prompts.jsonl");
let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  app.config.agents.default = "fake";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath,
    args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "situation", FAKE_PROMPT_LOG: prompts } })];
  server = await startServer(app, { port: 0, quiet: true });
  await startWorker(app);
}, 60_000);
afterAll(async () => { stopWorker(); await releaseAll(); await server?.close(); });
afterEach(() => { setDecisionFetchForTests(null); app.config.ai.decision.provider = ""; });
const make = (name: string) => saveSituation(app, "owner", { name, note: "核对范围，异常时私下通知", recognize: "群里说了演练开始", knobs: { batchMinutes: 0 } });
function signal(id: string, text = "演练开始 项目 A"): RuleEvent {
  return { key: `lark:${id}`, kind: "message", at: new Date().toISOString(), via: "test",
    chat: { id: "oc_demo", name: "项目 A 群", kind: "group" }, sender: { kind: "bot", name: "演练机器人" },
    message: { id, text, type: "text", mentionsOwner: false, mentionsBot: false } };
}
function fakeDecision(answer: (b: any) => unknown) {
  app.config.ai.providers = [{ id: "d", kind: "openai", name: "测试决策", backends: [] }];
  app.config.ai.decision = { provider: "d", model: "", fallback: "none", gatekeeper: true };
  setKey(home, "d", "test-key");
  setDecisionFetchForTests((async (_url: string, init: RequestInit) => new Response(JSON.stringify({ answers: [answer(JSON.parse(String(init.body)))] }))) as typeof fetch);
}
function toolContext(runId: string) {
  return { app, userId: "owner", actor: "agent" as const, role: "assistant" as const, runId, spaceId: "personal", spaces: null, tools: null };
}
const asOwner = async () => {
  const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
  const messageId = await addMessage(app, t.id, "user", "请保存这条持续跟进的规则");
  const r = await createRun(app, { userId: "owner", kind: "ask", lane: t.id, spaceId: "personal", input: { conversationId: t.id, messageIds: [messageId] }, title: "本人测试", notBefore: new Date(Date.now() + 600_000).toISOString() });
  return toolContext(r.id);
};

describe("持续跟进的规则", () => {
  it("固化并维护同一条规则；命中后经 fake ACP 处理；无模型并入最近一次，模型可拒绝和另开", async () => {
    const { context: c } = await make("例行演练");
    const id = situationRuleId(c.id);
    expect(await findRule(app, id)).toMatchObject({ name: c.name, enabled: true, origin: { kind: "situation", contextId: c.id, name: c.name }, actions: [{ type: "context", context: c.id }] });
    await dispatchRuleEvent(app, signal("om_test_a"));
    const [first] = await listSituations(app, "owner", { contextId: c.id });
    expect((await getItem(app, first.itemId)).sourceRefs).toEqual(["lark:om_test_a"]);
    const r = (await one<{ id: string }>(app.db, "select id from runs where lane=? and kind='ask'", first.conversationId))!;
    expect((await waitForRun(app, r.id)).status).toBe("done");
    expect(readFileSync(prompts, "utf8")).toContain("窗口内按说明盯着");
    await dispatchRuleEvent(app, signal("om_test_b"));
    expect(await listSituations(app, "owner", { contextId: c.id })).toHaveLength(1);
    fakeDecision(() => ({ type: "choice", choice: "unrelated" }));
    await dispatchRuleEvent(app, signal("om_test_c"));
    expect((await threadMessages(app, first.conversationId, { limit: 30 })).filter(m => m.role === "user")).toHaveLength(2);
    fakeDecision(() => ({ type: "choice", choice: "new" }));
    await dispatchRuleEvent(app, signal("om_test_d"));
    expect(await listSituations(app, "owner", { contextId: c.id })).toHaveLength(2);
    await saveSituation(app, "owner", { id: c.id, name: "项目演练", status: "paused" });
    expect(await findRule(app, id)).toMatchObject({ enabled: false, origin: { name: "项目演练" } });
    await expect(async () => saveRule(app, { ...(await findRule(app, id))!, temporary: undefined, enabled: true })).rejects.toThrow(/持续跟进的规则/);
    await deleteSituation(app, "owner", c.id);
    expect(await findRule(app, id)).toBeNull();
    expect(await listSituations(app, "owner", { contextId: c.id, status: "active" })).toHaveLength(0);
  }, 90_000);

  describe("持续跟进的快速通道", () => {
    const sent: { op: string; args: any }[] = [];
    const lookOf = async (lane: string) => (await listRuns(app, { kind: "first-look" })).filter(r => r.lane === lane);
    const promptsOf = () => readFileSync(prompts, "utf8").trim().split("\n").map(line => JSON.parse(line) as string);
    beforeAll(async () => {
      testLarkConfig(app).ownerOpenId = "ou_owner";
      app.config.agents.profiles.push(agentProfileSchema.parse({ id: "fake-look", transport: "acp", command: process.execPath,
        args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "first-look", FAKE_PROMPT_LOG: prompts } }));
      app.config.agents.roles["first-look"] = "fake-look";
      const send = (op: string) => async (args: any) => {
        sent.push({ op, args });
        return { code: 0, data: { message_id: `om_first_${sent.length}` } };
      };
      setLarkClient({ im: { message: { create: send("create"), reply: send("reply") } } } as never);
      await saveProbe(app, { name: "situation-status", description: "查演练状态", runtime: "node",
        code: "const e = JSON.parse(process.env.OMEM_EVENT); console.log('PROBE-OUT:' + (e.message?.id ?? e.kind));" }, "owner");
    });
    afterEach(() => { setFirstLookBudgetForTests(null); sent.length = 0; });
    afterAll(() => {
      delete app.config.agents.roles["first-look"];
      app.config.agents.profiles = app.config.agents.profiles.filter(p => p.id !== "fake-look");
      setLarkClient(null);
    });

    it("持续跟进默认照常跟，私聊卡片没有接着查", async () => {
      expect(app.config.firstLook.situationCanContinue).toBe(false);
      expect(configSchema.safeParse({ firstLook: { situationCanContinue: 1 } }).success).toBe(false);
      const { context: c } = await saveSituation(app, "owner", { name: "例行核对", note: "核对进度", recognize: "群里说了演练开始", knobs: { firstLook: true } });
      try {
        const { instance, runId } = await startSituation(app, "owner", c.id, "项目 A [answered]");
        const look = await waitForRun(app, (await lookOf(instance.conversationId))[0].id);
        expect(look.output.delivered).toMatchObject({ to: "dm" });
        expect(JSON.stringify(sent)).not.toContain("接着查");
        expect((await waitForRun(app, runId!)).status).toBe("done");
      } finally { await deleteSituation(app, "owner", c.id); }
    }, 90_000);

    it("手工开始的跟进也能从私聊卡片接着查，原会话收到方向，结论回私聊", async () => {
      const { context: c } = await saveSituation(app, "owner", { name: "查演练日期", note: "核对演练日期", recognize: "群里说了演练开始", knobs: { firstLook: true } });
      app.config.firstLook.situationCanContinue = true;
      try {
        const { instance, runId } = await startSituation(app, "owner", c.id, "项目 A 演练 [answered]");
        const look = await waitForRun(app, (await lookOf(instance.conversationId))[0].id);
        expect((await waitForRun(app, runId!)).status).toBe("done");
        expect(JSON.stringify(sent)).toContain("接着查");
        const { messageId } = look.output.delivered as { messageId: string };
        const click = await handleCardAction(app, { open_message_id: messageId, operator: { open_id: "ou_owner" },
          action: { form_value: { direction: "核对周三的时间" } } });
        expect(click.toast.content).toBe("已交给深查");
        const deep = (await getRun(app, look.id)).output.deep as { runId: string };
        const handled = await waitForRun(app, deep.runId);
        expect(handled).toMatchObject({ kind: "ask", status: "done", lane: instance.conversationId });
        expect(promptsOf().find(p => p.includes("核对周三的时间"))).toContain("快速结论 answered");
        expect((await getRun(app, look.id)).output.deepDelivered).toMatchObject({ runId: deep.runId, to: "dm" });
        expect(JSON.stringify(sent)).toContain("深查结论");
        expect(await listSituations(app, "owner", { contextId: c.id })).toHaveLength(1);
      } finally {
        app.config.firstLook.situationCanContinue = false;
        await deleteSituation(app, "owner", c.id);
      }
    }, 90_000);

    it("首个规则信号先查再看；答完照常处理，后续信号只跑预查", async () => {
      const { context: c } = await saveSituation(app, "owner", { name: "项目 B 演练", note: "核对项目 B 的演练范围", recognize: "群里说了演练开始",
        knobs: { batchMinutes: 0, firstLook: true, probes: ["situation-status"], firstTo: "chat", reply: "auto" } });
      try {
        await dispatchRuleEvent(app, signal("om_situation_first", "演练开始 项目 B [answered]"));
        const [i] = await listSituations(app, "owner", { contextId: c.id });
        const [look] = await lookOf(i.conversationId);
        const first = (await one<{ id: string }>(app.db, "select id from runs where lane=? and kind='ask'", i.conversationId))!;
        expect((await waitForRun(app, look.id)).output).toMatchObject({ outcome: "answered", delivered: { to: "chat" } });
        expect((await waitForRun(app, first.id)).status).toBe("done");
        const lookPrompt = promptsOf().find(p => p.includes("# 帮你回复：持续跟进「项目 B 演练」"))!;
        for (const piece of [c.note!, c.recognize!, "演练开始 项目 B", "PROBE-OUT:om_situation_first"]) expect(lookPrompt).toContain(piece);
        const handler = promptsOf().find(p => p.includes(`# 持续跟进：${i.title}`))!;
        for (const piece of ["PROBE-OUT:om_situation_first", "快速结论 answered", "窗口内别的运行"]) expect(handler).toContain(piece);
        expect(sent.find(x => x.op === "reply")?.args.path.message_id).toBe("om_situation_first");

        await dispatchRuleEvent(app, signal("om_situation_next", "演练开始 项目 B，后续进展"));
        const next = (await one<{ id: string }>(app.db, "select id from runs where lane=? and kind='ask' order by rowid desc", i.conversationId))!;
        expect(next.id).not.toBe(first.id);
        expect((await waitForRun(app, next.id)).status).toBe("done");
        expect(await lookOf(i.conversationId)).toHaveLength(1);
        expect(promptsOf().find(p => p.includes("PROBE-OUT:om_situation_next"))).toContain(`事项 ${i.itemId}`);
        expect(sent.filter(x => x.op === "reply")).toHaveLength(1);
      } finally { await deleteSituation(app, "owner", c.id); }
    }, 90_000);

    it("本人已经在群里回了：帮你回复不看也不弹卡片，告诉处理的这一轮", async () => {
      const { context: c } = await saveSituation(app, "owner", { name: "项目 C 值班", note: "核对项目 C 的问题", recognize: "群里有人提问",
        knobs: { batchMinutes: 0, firstLook: true, firstTo: "ephemeral" } });
      try {
        const t = Date.now();
        await run(app.db, "insert into lark_messages(message_id, chat_id, sender_kind, sender_name, content, create_ms) values(?,?,?,?,?,?)", "om_c_ask", "oc_demo", "user", "小王", "演练开始 项目 C 帮忙看看", t - 60_000);
        await run(app.db, "insert into lark_messages(message_id, chat_id, sender_kind, sender_name, content, create_ms) values(?,?,?,?,?,?)", "om_c_owner", "oc_demo", "owner", "本人", "我来看", t - 30_000);
        await dispatchRuleEvent(app, signal("om_c_ask", "演练开始 项目 C 帮忙看看"));
        const [i] = await listSituations(app, "owner", { contextId: c.id });
        const [look] = await lookOf(i.conversationId);
        expect((await waitForRun(app, look.id)).output).toMatchObject({ yielded: "这几条之后本人已经在群里回了", quiet: true });
        expect((await waitForRun(app, look.id)).output.stages).not.toHaveProperty("look");
        const handlerRun = (await one<{ id: string }>(app.db, "select id from runs where lane=? and kind='ask'", i.conversationId))!;
        expect((await waitForRun(app, handlerRun.id)).status).toBe("done");
        expect(promptsOf().find(p => p.includes(`# 持续跟进：${i.title}`))).toContain("本人已经在管这一次");
        expect(sent).toHaveLength(0);
      } finally { await deleteSituation(app, "owner", c.id); }
    }, 90_000);

    it("手工开始超时照常处理，非群事件降为私聊；当天先看上限不挡新开", async () => {
      setFirstLookBudgetForTests(2000);
      const { context: c } = await saveSituation(app, "owner", { name: "手工演练", note: "核对范围", recognize: "群里说了演练开始",
        knobs: { batchMinutes: 0, perDay: 1, firstLook: true, probes: ["situation-status"], firstTo: "ephemeral" } });
      try {
        const { instance: i, runId } = await startSituation(app, "owner", c.id, "练习超时 [slow]");
        const [look] = await lookOf(i.conversationId);
        expect((await waitForRun(app, look.id)).output).toMatchObject({ outcome: "escalate", stages: { look: { by: "host", reason: expect.stringContaining("秒内没看完") } }, delivered: { to: "none", withheld: true } });
        expect((await waitForRun(app, runId!)).status).toBe("done");
        const handler = promptsOf().find(p => p.includes(`# 持续跟进：${i.title}`))!;
        expect(handler).toContain("PROBE-OUT:situation-start");
        expect(handler).toContain("帮你回复（快模型）没有结论");
        expect(handler).toContain("先查名单库里有没有这个 UID");
        // Nothing found yet: no card at all before the round's own result.
        expect(sent.find(x => x.op === "create" && JSON.stringify(x.args).includes("帮你回复"))).toBeUndefined();
        expect(JSON.stringify(sent)).not.toContain("不用查了");
        expect(JSON.stringify(sent)).not.toContain('"action":"continue"');
        const second = await startSituation(app, "owner", c.id, "当天另一次");
        expect(await lookOf(second.instance.conversationId)).toHaveLength(0);
        expect((await waitForRun(app, second.runId!)).status).toBe("done");
      } finally { await deleteSituation(app, "owner", c.id); }
    }, 90_000);
  });

  it("给其他运行带现状；收事项事件、变化和本人在别处的话，不回自己的记录或重复信息", async () => {
    const { context: c } = await make("项目 A 值守");
    const { instance: i, runId } = await startSituation(app, "owner", c.id, "版本 A");
    await waitForRun(app, runId!);
    await updateSituation(app, i, { current: "刚验证项目 A 的入口", watch: ["项目 A"] }, runId!);
    const other = await receive(app, { userId: "owner", channel: "web", text: "请核对项目 A 的表现" });
    expect((await waitForRun(app, other.runId!)).status).toBe("done");
    expect(readFileSync(prompts, "utf8")).toContain("正在进行的跟进");
    expect(readFileSync(prompts, "utf8")).toContain("刚验证项目 A 的入口");
    await addItemEvent(app, i.itemId, "note", "看完自己的记录", "agent", [], runId!);
    await addItemEvent(app, i.itemId, "note", "发现入口出错", "agent", [], other.runId!);
    await addChange(app, { itemId: i.itemId, type: "info", summary: "核对了入口变化", origin: "owner", runId: other.runId! });
    const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web", title: "另一个会话" });
    await addMessage(app, t.id, "user", "项目 A 改回旧版本");
    await addMessage(app, t.id, "user", "中午吃什么");
    fakeDecision(b => ({ type: "predicate", probability: JSON.stringify(b.input).includes("项目 A 改回旧版本") ? 0.95 : 0.05 }));
    await tickSituations(app);
    await tickSituations(app);
    const texts = (await threadMessages(app, i.conversationId, { limit: 60 })).filter(m => m.role === "user").map(m => m.text).join("\n");
    expect(texts).toContain(`运行 ${other.runId}`);
    expect(texts).toContain("核对了入口变化");
    expect(texts).not.toContain("看完自己的记录");
    expect(texts).not.toContain("中午吃什么");
    expect(texts.match(/项目 A 改回旧版本/g)).toHaveLength(1);
    const at = Date.now();
    await run(app.db, "update situation_instances set window_until=? where id=?", new Date(at - 1000).toISOString(), i.id);
    await closeDueSituations(app, at);
    const closing = (await requireInstance(app, "owner", i.id)).closingRun;
    expect(closing).toBeTruthy();
    await waitForRun(app, closing!);
    expect(await requireInstance(app, "owner", i.id)).toMatchObject({ status: "ended", summary: "刚验证项目 A 的入口" });
    expect((await getItem(app, i.itemId)).status).toBe("done");
    const b = await startSituation(app, "owner", c.id, "版本 B");
    await waitForRun(app, b.runId!);
    await run(app.db, "update situation_instances set window_until=? where id=?", new Date(at - 1000).toISOString(), b.instance.id);
    await closeDueSituations(app);
    const wrap = (await requireInstance(app, "owner", b.instance.id)).closingRun;
    expect((await waitForRun(app, wrap!)).status).toBe("done");
    expect((await requireInstance(app, "owner", b.instance.id)).summary).toBe("已核对版本 B 的恢复。");
    await deleteSituation(app, "owner", c.id);
  }, 90_000);

  it("仅本人对话可设，提议等确认，改说明返回前后对照", async () => {
    const ctx = await asOwner();
    const draft = await callTool(ctx, "save_situation", { name: "项目 A 提测", note: "先看提测范围", recognize: "群里说演练开始", reply: "auto" });
    expect(draft.text).toContain("等待本人启用");
    const ask = (await one<{ id: string; contextId: string }>(app.db, "select id,json_extract(context,'$.contextId') contextId from asks where run_id=?", ctx.runId))!;
    expect(await requireSituation(app, "owner", ask.contextId)).toMatchObject({ status: "paused", knobs: { reply: "none" } });
    await answerAsk(app, ask.id, { choice: 0, by: "owner" });
    expect((await findRule(app, situationRuleId(ask.contextId)))?.enabled).toBe(true);
    expect((await requireSituation(app, "owner", ask.contextId)).knobs.reply).toBe("auto");
    const edit = await callTool(ctx, "save_situation", { id: ask.contextId, note: "提测还要看已知限制", owner_requested: true });
    expect(edit.text).toContain("原说明：先看提测范围");
    expect(edit.text).toContain("新说明：提测还要看已知限制");
    expect((await callTool({ ...ctx, runId: null }, "save_situation", { name: "不能建" })).isError).toBe(true);
    await deleteSituation(app, "owner", ask.contextId);
  }, 90_000);

  it("三轮才可提议，在待处理和今天可答，不用后不再提同类", async () => {
    const i = await upsertItem(app, undefined, { title: "与项目 A 一起演练" }, "user");
    const t = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web", settings: { itemId: i.id } });
    await addLocalMaterials(app, i.id, [{ kind: "conversation", ref: t.id }], "owner");
    for (const text of ["先核对范围", "再查测试记录", "最后收集结论"]) {
      const r = await receive(app, { userId: "owner", conversationId: t.id, text });
      await waitForRun(app, r.runId!);
      if (text === "再查测试记录") expect(await teachingSteps(app, await getItem(app, i.id))).toHaveLength(2);
    }
    const done = await upsertItem(app, i.id, { status: "done" }, "user");
    expect(await teachingSteps(app, done)).toHaveLength(3);
    const teaching = await queueSituationTeaching(app, done) ?? (await one<{ id: string }>(app.db, "select id from runs where lane=?", `situation-teaching:${i.id}`))!;
    const args = { name: "项目 A 演练", recognize: "有人发出开始信号", note: "先读范围，再查记录", steps: ["核对范围", "查测试记录", "收集结论"], until: "收集结论" };
    const wrong = await createRun(app, { kind: "item-settle", userId: "owner", spaceId: done.spaceId, title: "另一个事项", input: { situationTeaching: "elsewhere" } });
    await expect(proposeSituation(app, i.id, wrong.id, args)).rejects.toMatchObject({ status: 403 });
    await run(app.db, "update runs set scope=? where id=?", JSON.stringify([done.spaceId]), teaching.id);
    await expect(proposeSituation(app, i.id, teaching.id, args)).rejects.toMatchObject({ status: 403 });
    await run(app.db, "update runs set scope=null where id=?", teaching.id);
    expect(await proposeSituation(app, i.id, teaching.id, { ...args, gist: "核对范围后查记录收结论" })).toContain("明早的卡片上问本人一次");
    const p = (await pendingActions(app, "owner")).find(x => x.label === "持续跟进" && x.itemId === i.id)!;
    expect(p.askId).toBeTruthy();
    expect((await buildToday(app, undefined, "owner"))?.fields.find(f => f.id === `sit_${p.askId}`)).toMatchObject({ options: ["可以", "改一改", "不用"] });
    await answerAsk(app, p.askId!, { choice: 2, by: "owner" });
    expect(await proposeSituation(app, i.id, teaching.id, args)).toContain("说过不用");
    fakeDecision(() => ({ type: "predicate", probability: 0.99 }));
    expect(await proposeSituation(app, i.id, teaching.id, { ...args, name: "项目 A 例行练习" })).toContain("同类的持续跟进不用再提");
  }, 90_000);

  it("复用关注 HTTP 接口并可手工开始、结束或读实例", async () => {
    const created = await server.inject({ method: "POST", url: "/api/listen", payload: { kind: "situation", name: "接口演练", note: "核对演练结果", recognize: "发出开始信号", knobs: { batchMinutes: 0 } } });
    expect(created.statusCode, created.body).toBe(200);
    const c = created.json();
    expect(c).toMatchObject({ userId: "owner", kind: "situation", recognize: "发出开始信号" });
    const started = await server.inject({ method: "POST", url: `/api/listen/${c.id}/start`, payload: { about: "手工开一次" } });
    expect(started.statusCode, started.body).toBe(200);
    const { instance } = started.json();
    expect((await server.inject({ url: `/api/situation-instances?contextId=${c.id}&status=active` })).json()).toMatchObject([{ id: instance.id, status: "active" }]);
    expect((await server.inject({ url: `/api/situation-instances/${instance.id}` })).json()).toMatchObject({ item: { id: instance.itemId } });
    expect((await server.inject({ method: "POST", url: `/api/situation-instances/${instance.id}/end`, payload: { summary: "人工确认结束" } })).json()).toMatchObject({ status: "ended", summary: "人工确认结束" });
    expect((await server.inject({ method: "DELETE", url: `/api/listen/${c.id}` })).json()).toEqual({ ok: true });
  }, 90_000);

  it("限制每类同时进行和每天新开次数", async () => {
    const { context: c } = await make("重复演练");
    for (let n = 0; n < MAX_PER_DAY; n++) {
      if (n === MAX_ACTIVE) await expect(startSituation(app, "owner", c.id, "超上限")).rejects.toThrow(/同时/);
      if (n >= MAX_ACTIVE) {
        const i = (await listSituations(app, "owner", { contextId: c.id, status: "active" })).at(-1)!;
        await finishSituation(app, "owner", i.id);
      }
      await startSituation(app, "owner", c.id, `第 ${n + 1} 次`);
    }
    for (const i of await listSituations(app, "owner", { contextId: c.id, status: "active" })) await finishSituation(app, "owner", i.id);
    await expect(startSituation(app, "owner", c.id, "超上限")).rejects.toThrow(/今天/);
    expect(await all(app.db, "select id from situation_instances where context_id=?", c.id)).toHaveLength(MAX_PER_DAY);
    expect(await listSituations(app, "member", { contextId: c.id })).toEqual([]);
  }, 90_000);
});
