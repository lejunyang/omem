import { seqMap } from "../../../src/core/seq.ts";
import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import YAML from "yaml";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { setKey } from "../../../src/kernel/agent/ai/ai-keys.ts";
import { setDecisionFetchForTests, resetDecisionCooldownForTests } from "../../../src/kernel/asks/decision.ts";
import { appendToSource, sourceText, upsertSource } from "../../../src/context/sources/store.ts";
import { upsertItem, getItem } from "../../../src/context/items/store.ts";
import { addMaterials } from "../../../src/context/items/work/materials.ts";
import { recordChange } from "../../../src/context/items/changes/changes.ts";
import { createThread, addMessage } from "../../../src/kernel/agent/session/threads.ts";
import { createRun, getRun, listRuns, __testHandlers } from "../../../src/kernel/agent/run/runs.ts";
import { answerAsk, createAsk, getAsk, listAsks } from "../../../src/kernel/asks/asks.ts";
import { callTool, revokeToolToken, toolContextForToken, type ToolContext } from "../../../src/agents/tools.ts";
import { loadRole } from "../../../src/kernel/agent/run/runner.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { saveFlow } from "../../../src/loops/flows/definitions.ts";
import * as engine from "../../../src/loops/flows/engine.ts";
import { startFlow, stopFlow, flowView, flowReminders, ownerAction } from "../../../src/loops/flows/engine.ts";
import { followContexts, followLimit, finishFollow, noteItemChange, recentChanges, settleChange } from "../../../src/loops/flows/follow/index.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { getStage } from "../../../src/loops/flows/store.ts";
import { mentionDeniedTools, mentionTools, type MentionInfo } from "../../../src/loops/mentions/mentions.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
const owner = { actor: "owner", userId: "owner" };
async function setup(stages: object[] = [{ id: "code", name: "编码", by: "wait" }, { id: "verify", name: "验证", by: "wait" }, { id: "end", name: "结束", by: "wait" }]) {
  const app = await testApp(); apps.push(app); app.config.flows.autoAdvance = 20;
  // 这里一批接一批地看；攒到一起的间隔在 follow/pace.test.ts 里测。
  app.config.flows.follow.gapMinutes = 0;
  const item = await upsertItem(app, undefined, { title: "示例商城退款", detail: "退商品款", dueAt: "2026-12-01" }, "user");
  const src = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_example", title: "示例商城讨论", lines: ["原来的需求"], meta: { chatId: "oc_example" } });
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,content,create_ms) values('history','oc_example',?,1,'原来的需求',?)", src.id, Date.now() - 3600000);
  await addMaterials(app, item.id, [{ kind: "source", ref: src.id }], "owner");
  await saveFlow(app, YAML.stringify({ id: "demo", name: "示例交付", stages }), "owner");
  await startFlow(app, item.id, "demo", owner);
  let line = 1;
  const message = async (kind = "user", ageMinutes = 0, content = "小王提出部分发货的运费也要退") => {
    line++;
    await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_example", title: "示例商城讨论", lines: [content] });
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_name,content,create_ms) values(?,?,?,?,?,?,?,?)", `msg_${line}`, "oc_example", src.id, line, kind, kind === "owner" ? "本人" : "小王", content, Date.now() + 1 - ageMinutes * 60000);
    return `src:${src.id}#L${line}`;
  };
  const queued = () => listRuns(app, { kind: "item-follow" });
  const processing = async () => {
    app.config.flows.follow.maxMessages = 1;
    const ref = await message();
    await followContexts(app);
    const r = (await queued())[0]; expect(r).toBeDefined();
    await run(app.db, "update runs set status='running' where id=?", r.id);
    return { r: await getRun(app, r.id), ref };
  };
  return { app, item, src, message, queued, processing };
}
afterEach(async () => {
  vi.restoreAllMocks(); setDecisionFetchForTests(null); resetDecisionCooldownForTests();
  await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  for (const app of apps.splice(0)) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { force: true, recursive: true }); }
});

describe("流程上下文跟进", () => {
  it("每天达到上限保留游标和新内容，只记一次，次日恢复；零不限", async () => {
    const t = await setup();
    // Far from the due date: within two days of it the day's allowance doubles (followLimit).
    await run(t.app.db, "update items set due_at=? where id=?", new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10), t.item.id);
    t.app.config.flows.follow.maxRunsPerDay = 1;
    const { r } = await t.processing();
    await finishFollow(t.app, r); await run(t.app.db, "update runs set status='done' where id=?", r.id);
    await t.message();
    const cursor = await one(t.app.db, "select * from item_follow_cursors where item_id=?", t.item.id);
    await followContexts(t.app); await followContexts(t.app);
    expect(await t.queued()).toHaveLength(1);
    expect(await one(t.app.db, "select * from item_follow_cursors where item_id=?", t.item.id)).toEqual(cursor);
    const signals = await all<{ outcome: string }>(t.app.db, "select outcome from flow_signals where json_extract(keys,'$.capped')=1");
    expect(signals).toEqual([{ outcome: "今天已经看了 1 批，剩下的明天一起看" }]);
    expect((await flowView(t.app, t.item.id)).flow!.followCapped).toBe(true);
    expect(Array.isArray((await flowView(t.app, t.item.id)).follow)).toBe(true);
    await followContexts(t.app, new Date(Date.now() + 86400000)); expect(await t.queued()).toHaveLength(2);
    await run(t.app.db, "update runs set status='done' where kind='item-follow'");
    t.app.config.flows.follow.maxRunsPerDay = 0;
    await followContexts(t.app); expect(await t.queued()).toHaveLength(3);
    expect((await flowView(t.app, t.item.id)).flow!.followCapped).toBe(false);
  });
  it("按配置时区数起过运行的批次，跨 UTC 日期仍属同一天；无关和上限提示不占额度", async () => {
    const t = await setup(); t.app.config.timezone = "America/Los_Angeles"; t.app.config.flows.follow.maxRunsPerDay = 2;
    await upsertItem(t.app, t.item.id, { dueAt: null }, "user");
    for (const [at, keys] of [
      ["2026-11-30T23:00:00.000Z", { runId: "first" }], ["2026-12-01T00:00:00.000Z", { runId: "second" }],
      ["2026-12-01T00:10:00.000Z", {}], ["2026-12-01T00:20:00.000Z", { capped: true }],
    ] as const) await run(t.app.db, "insert into flow_signals(at,type,keys,item_id,stage_id,outcome) values(?,'context.batch',?,?,'','示例')", at, JSON.stringify(keys), t.item.id);
    expect(await followLimit(t.app, t.item.id, new Date("2026-12-01T01:00:00.000Z"))).toEqual({ capped: true, count: 2, noted: true });
    expect(await followLimit(t.app, t.item.id, new Date("2026-12-01T09:00:00.000Z"))).toEqual({ capped: false, count: 0, noted: false });
  });
  it("关闭跟进不处理；开始后回溯追加的历史消息不当作新内容", async () => {
    const t = await setup();
    await t.message("user", 60); await followContexts(t.app, new Date(Date.now() + 21 * 60000)); expect(await t.queued()).toHaveLength(0);
    t.app.config.flows.follow.enabled = false; t.app.config.flows.follow.maxMessages = 1;
    await t.message(); await followContexts(t.app); expect(await t.queued()).toHaveLength(0);
    t.app.config.flows.follow.enabled = true; await followContexts(t.app); expect(await t.queued()).toHaveLength(1);
  });
  it("处理器通过只读角色交结果；失败记结局并保留游标", async () => {
    const t = await setup(); const { r } = await t.processing();
    const invoke = () => __testHandlers.get("item-follow")!({ app: t.app, run: r, signal: new AbortController().signal, event: () => {}, output: () => {} });
    const agent = vi.spyOn(runner, "runRole").mockRejectedValueOnce(new Error("模型暂不可用"));
    await expect(invoke()).rejects.toThrow("暂不可用");
    expect((await flowView(t.app, t.item.id)).follow[0]).toMatchObject({ line: 1, pending: 1 });
    expect(await one(t.app.db, "select outcome from flow_signals where json_extract(keys,'$.runId')=?", r.id)).toEqual({ outcome: "提炼未完成，保留游标待重试" });
    agent.mockResolvedValueOnce({ text: "已结束", ai: "example", sessionId: null } as unknown as Awaited<ReturnType<typeof runner.runRole>>);
    await invoke();
    expect(agent).toHaveBeenLastCalledWith(t.app, expect.objectContaining({ role: "item-follow", runId: r.id, userId: "owner", spaces: ["personal"] }));
    expect((await flowView(t.app, t.item.id)).follow[0]).toMatchObject({ line: 2, pending: 0 });
  });
  it("助手已经从同一条消息记下的变化，跟进时补进那一条，不另记", async () => {
    const t = await setup();
    const { r, ref } = await t.processing();
    const { addChange } = await import("../../../src/context/items/changes/changes.ts");
    const first = await addChange(t.app, { itemId: t.item.id, type: "scope", summary: "运费也要退", refs: [ref], origin: "owner" });
    const got = await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: "小王提出部分发货的运费也要退", detail: "群里提的", refs: [ref] });
    expect(got.id).toBe(first);
    expect(await all(t.app.db, "select 1 from item_changes where item_id=? and type='scope'", t.item.id)).toHaveLength(1);
    expect(await one(t.app.db, "select summary, detail, origin from item_changes where id=?", first)).toEqual({ summary: "小王提出部分发货的运费也要退", detail: "群里提的", origin: "owner" });
    // The message now says what it became.
    const { handlingOf } = await import("../../../src/kernel/runs/handling.ts");
    expect((await handlingOf(t.app, "msg_2")).map((h) => [h.actor, h.decision, h.changeId])).toEqual(expect.arrayContaining([["assistant", "noted", first], ["follow", "noted", first]]));
  });
  it("并进正在运行的阶段，新任务包含变化反馈和最近变化", async () => {
    const t = await setup([{ id: "code", name: "编码", by: { run: {} } }, { id: "end", name: "收尾", by: "wait" }]);
    const original = (await getStage(t.app, t.item.id, "code")).control.runId;
    const { r, ref } = await t.processing();
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: "小王提出运费也要退", stages: ["code"], refs: [ref] });
    await finishFollow(t.app, r); await answerAsk(t.app, (await listAsks(t.app, { runId: r.id }))[0].id, { choice: 0, by: "owner" });
    const s = await getStage(t.app, t.item.id, "code"); expect(s.control.runId).not.toBe(original);
    expect((await getRun(t.app, s.control.runId!)).input.task).toContain("本人说还不行，原因：小王提出运费也要退");
    expect((await getRun(t.app, s.control.runId!)).input.task).toContain("[scope/merged]");
  });
  it("本人自己说的范围变化直接并进，同一段几条合成一次重开；别人提的照样问", async () => {
    const t = await setup([{ id: "code", name: "编码", by: { run: {} } }, { id: "end", name: "收尾", by: "wait" }]);
    const original = (await getStage(t.app, t.item.id, "code")).control.runId;
    t.app.config.flows.follow.maxMessages = 1;
    const said = await t.message("owner", 0, "帮我把部分发货的运费也退了"), also = await t.message("owner", 0, "退款单上也要显示运费");
    const proposed = await t.message("user", 0, "小王提出优惠券也要退");
    await followContexts(t.app);
    const r = (await t.queued())[0]; await run(t.app.db, "update runs set status='running' where id=?", r.id);
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: "本人要求运费也退", stages: ["code"], refs: [said], decided: true });
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: "本人要求退款单显示运费", stages: ["code"], refs: [also], decided: true });
    // Said to be settled, but only a colleague said it: still the owner's to decide.
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: "小王提出优惠券也要退", stages: ["code"], refs: [proposed], decided: true });
    await finishFollow(t.app, await getRun(t.app, r.id));
    const asks = await listAsks(t.app, { runId: r.id });
    expect(asks).toHaveLength(1); expect(asks[0].question).toContain("优惠券");
    expect((await recentChanges(t.app, t.item.id)).map((c) => [c.summary, c.status])).toEqual(expect.arrayContaining([["本人要求运费也退", "merged"], ["本人要求退款单显示运费", "merged"], ["小王提出优惠券也要退", "asked"]]));
    const s = await getStage(t.app, t.item.id, "code"); expect(s.control.runId).not.toBe(original);
    const task = String((await getRun(t.app, s.control.runId!)).input.task);
    expect(task).toContain("本人要求运费也退"); expect(task).toContain("本人要求退款单显示运费");
    expect(await all(t.app.db, "select 1 from item_stage_log where item_id=? and stage_id='code' and event='reopen'", t.item.id)).toHaveLength(1);
    expect(await one(t.app.db, "select outcome from flow_signals where json_extract(keys,'$.runId')=?", r.id)).toEqual({ outcome: "记了 3 条变化，问了本人 1 条，并进 2 条" });
  });
  it("范围内的两条反馈只重开一次、不通知本人，下一步随阶段走", async () => {
    const t = await setup([{ id: "code", name: "编码", by: { run: {} } }, { id: "end", name: "收尾", by: "wait" }]);
    await ownerAction(t.app, t.item.id, "code", "done", "完成第一版", "owner");
    t.app.config.flows.follow.maxMessages = 1;
    const issue = await t.message("user", 0, "验收发现附件没保留"), feedback = await t.message("user", 0, "按验收标准保留说明链接");
    await followContexts(t.app);
    const r = (await t.queued())[0]; await run(t.app.db, "update runs set status='running' where id=?", r.id);
    const shared = { item: t.item.id, stages: ["code"], fold: "in-scope" as const };
    const change = await noteItemChange(t.app, r.id, { ...shared, type: "blocker", summary: "附件保存有缺陷", refs: [issue], steps: [
      { who: "me-read", step: "核对附件保存", done_when: "重新打开还能看到附件" },
      { who: "other", step: "回查验收结果", done_when: "验收通过", waiting_for: "小王", check_at: "2026-12-02T09:00:00+08:00" },
    ] });
    await noteItemChange(t.app, r.id, { ...shared, type: "scope", summary: "恢复说明链接", refs: [feedback] });
    await Promise.all([finishFollow(t.app, r), finishFollow(t.app, r)]);
    expect(await listAsks(t.app, { runId: r.id })).toHaveLength(0);
    expect(await listRuns(t.app, { kind: "item-takeover" })).toHaveLength(0);
    expect((await recentChanges(t.app, t.item.id)).find(c => c.id === change.id)).toMatchObject({ status: "merged", steps: [{ status: "flow" }, { status: "flow" }] });
    const reopened = await all(t.app.db, "select 1 from item_stage_log where item_id=? and event='reopen'", t.item.id);
    expect(reopened).toHaveLength(1);
    const task = (await getRun(t.app, (await getStage(t.app, t.item.id, "code")).control.runId!)).input.task;
    for (const phrase of ["核对附件保存", "重新打开还能看到附件", "等小王", "恢复说明链接", issue, feedback]) expect(task).toContain(phrase);
    // Taking the feedback in is the assistant's own work: on the timeline, and nobody is told.
    expect(await all(t.app.db, "select title from notifications")).toEqual([]);
    expect((await all<{ note: string }>(t.app.db, "select note from item_stage_log where item_id=? and event='reopen'", t.item.id))[0].note).toContain("附件保存有缺陷");
    expect(String(task)).toContain("给本人的结果先说因为什么新情况");
  });
  it("范围内的反馈无法重开时用原来的选择卡", async () => {
    const t = await setup();
    const { r, ref } = await t.processing();
    vi.spyOn(engine, "reopenStage").mockRejectedValueOnce(new Error("演示重开失败"));
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: "恢复帮助入口", stages: ["code"], refs: [ref], fold: "in-scope" });
    await finishFollow(t.app, r);
    expect((await listAsks(t.app, { runId: r.id }))[0].options.map(o => o.label)).toEqual(["并进这件事", "另开一件事", "不用管"]);
    expect((await recentChanges(t.app, t.item.id))[0].status).toBe("asked");
  });
  it.each(["ask", "in-scope"] as const)("另一件事项先按 %s 处理时，重叠行只记账", async (fold) => {
    const t = await setup();
    const other = await upsertItem(t.app, undefined, { title: "示例商城缺陷" }, "user");
    await addMaterials(t.app, other.id, [{ kind: "source", ref: t.src.id }], "owner");
    await startFlow(t.app, other.id, "demo", owner);
    t.app.config.flows.follow.maxMessages = 1;
    const first = await t.message(), second = await t.message(), third = await t.message();
    await followContexts(t.app);
    const [a, b] = await seqMap([t.item.id, other.id], async id => (await t.queued()).find(r => r.input.itemId === id)!);
    for (const r of [a, b]) await run(t.app.db, "update runs set status='running' where id=?", r.id);
    const finding = { type: "blocker" as const, summary: "附件未保存", stages: ["code"] };
    await noteItemChange(t.app, a.id, { ...finding, item: t.item.id, refs: [`${first}-${second.split("#")[1]}`], fold });
    await noteItemChange(t.app, b.id, { ...finding, item: other.id, refs: [`${second}-${third.split("#")[1]}`], fold: "in-scope",
      steps: [{ who: "me-read", step: "核对保存", done_when: "查到原因" }] });
    for (const r of [a, b]) await finishFollow(t.app, r);
    expect(await listAsks(t.app, { runId: a.id })).toHaveLength(fold === "ask" ? 1 : 0);
    expect(await listAsks(t.app, { runId: b.id })).toHaveLength(0);
    expect((await recentChanges(t.app, other.id))[0]).toMatchObject({ status: "elsewhere", detail: expect.stringContaining(t.item.title), steps: [{ status: "skipped" }] });
    expect(await all(t.app.db, "select 1 from item_stage_log where item_id=? and event='reopen'", other.id)).toHaveLength(0);
    expect(await listRuns(t.app, { kind: "item-takeover" })).toHaveLength(0);
  });
  it.each([true, false])("有人找你与事项跟进并发，同一段话只重开一次（跟进先到：%s）", async (followFirst) => {
    const t = await setup([{ id: "code", name: "编码", by: { run: {} } }, { id: "end", name: "收尾", by: "wait" }]);
    const { r, ref } = await t.processing();
    const info = { chatId: "oc_example", refs: [ref], reply: "draft" } as MentionInfo;
    const m = await createRun(t.app, { userId: "owner", kind: "agent", title: "有人找你", input: { mention: info } });
    const args = { item: t.item.id, stage: "code", reason: "附件保存后丢失，补齐保存并用验收样例复测", refs: [ref] };
    t.app.baseUrl = "http://127.0.0.1:1";
    const prep = await runner.prepareRun(t.app, { actor: { role: "assistant" }, spaceId: "personal", runId: m.id,
      denyTools: mentionDeniedTools(), addTools: await mentionTools(t.app, "owner", info), lark: { chats: [] } });
    const ctx = (await toolContextForToken(t.app, prep.token))!;
    try {
      expect(ctx.tools?.has("stage_reopen")).toBe(true);
      await noteItemChange(t.app, r.id, { item: t.item.id, type: "blocker", summary: "附件保存后丢失", refs: [ref], stages: ["code"], fold: "in-scope" });
      const mention = () => callTool(ctx, "stage_reopen", args);
      if (followFirst) {
        await Promise.all([finishFollow(t.app, r), mention().then(result => expect(result.text).toContain("已经按这段原话重开"))]);
      } else {
        const unrelated = await upsertItem(t.app, undefined, { title: "另一件示例事项" }, "user");
        await startFlow(t.app, unrelated.id, "demo", owner);
        expect((await callTool(ctx, "stage_reopen", { ...args, item: unrelated.id })).text).toContain("事项材料里没有");
        expect((await callTool(ctx, "stage_reopen", { ...args, refs: [] })).text).toContain("触发这次处理的原话");
        expect((await mention()).isError).toBe(false);
        const task = (await getRun(t.app, (await getStage(t.app, t.item.id, "code")).control.runId!)).input.task;
        expect(task).toContain(args.reason);
        expect(task).toContain(ref);
        await finishFollow(t.app, r);
      }
    } finally { await revokeToolToken(prep.token); }
    expect(await all(t.app.db, "select 1 from item_stage_log where item_id=? and event='reopen'", t.item.id)).toHaveLength(1);
    expect((await recentChanges(t.app, t.item.id))[0].status).toBe("merged");
    expect(await listAsks(t.app, { runId: r.id })).toHaveLength(0);
  });

  it("从流程开始时的末尾订阅；不到安静时间继续攒，安静后由巡检起运行", async () => {
    const t = await setup();
    expect((await flowView(t.app, t.item.id)).follow[0]).toMatchObject({ sourceId: t.src.id, line: 1, pending: 0 });
    await followContexts(t.app); expect(await t.queued()).toHaveLength(0);
    await t.message(); await followContexts(t.app); expect(await t.queued()).toHaveLength(0);
    expect((await flowView(t.app, t.item.id)).follow[0].pending).toBe(1);
    await followContexts(t.app, new Date(Date.now() + 21 * 60000));
    expect(await t.queued()).toHaveLength(1); expect(String((await t.queued())[0].input.task)).not.toContain("#L1]");
  });
  it("攒够三十条立即处理，多次并发巡检和运行期间都不会重排", async () => {
    const t = await setup();
    for (let i = 0; i < 30; i++) await t.message();
    await Promise.all([followContexts(t.app), followContexts(t.app), flowReminders(t.app)]);
    expect(await t.queued()).toHaveLength(1);
    await run(t.app.db, "update runs set status='running' where id=?", (await t.queued())[0].id);
    await t.message(); await followContexts(t.app); expect(await t.queued()).toHaveLength(1);
  });
  it("助手、机器人与系统的行不计数，也不延后本人消息的安静时间", async () => {
    const t = await setup();
    for (let i = 0; i < 35; i++) await t.message(i % 2 ? "app" : "assistant");
    await t.message("system"); await followContexts(t.app); expect(await t.queued()).toHaveLength(0);
    await t.message("owner", 0, "本人同意退运费"); await t.message("app", -20);
    await followContexts(t.app, new Date(Date.now() + 21 * 60000)); expect(await t.queued()).toHaveLength(1);
    expect(String((await t.queued())[0].input.task)).toContain("本人（owner）：本人同意退运费");
    expect(String((await t.queued())[0].input.task)).not.toContain("（app）");
  });
  it.each([0.9, 0.55])("预筛无关概率 %s：只在达到门槛时跳过，记录 decisions", async (probability) => {
    const t = await setup(); t.app.config.flows.follow.maxMessages = 1;
    t.app.config.ai.providers = [{ id: "decision", name: "决策", kind: "openai", backends: [] }];
    t.app.config.ai.decision.provider = "decision"; t.app.config.ai.decision.model = "decision-model";
    setKey(t.app.home, "decision", "example-key");
    setDecisionFetchForTests(async () => new Response(JSON.stringify({ answers: [{ name: "q", type: "predicate", probability: 1 - probability }] })));
    await t.message(); await followContexts(t.app);
    expect(await t.queued()).toHaveLength(probability >= 0.6 ? 0 : 1);
    expect(await one(t.app.db, "select scene,threshold,taken from decisions")).toMatchObject({ scene: "follow", threshold: 0.6, taken: probability >= 0.6 ? "no" : "yes" });
    if (probability >= 0.6) {
      expect((await flowView(t.app, t.item.id)).follow[0]).toMatchObject({ line: 2, pending: 0 });
      expect(await one(t.app.db, "select outcome from flow_signals where type='context.batch'")).toEqual({ outcome: "看过，无关" });
    }
  });
  it("没配决策模型或模型失败都照常起运行", async () => {
    const t = await setup(); const { r } = await t.processing(); expect(r.kind).toBe("item-follow");
    expect(await all(t.app.db, "select * from decisions")).toHaveLength(0);
    await run(t.app.db, "update runs set status='done' where id=?", r.id); await finishFollow(t.app, r);
    t.app.config.ai.providers = [{ id: "decision", name: "决策", kind: "openai", backends: [] }];
    t.app.config.ai.decision.provider = "decision"; t.app.config.ai.decision.model = "decision-model";
    setKey(t.app.home, "decision", "example-key"); setDecisionFetchForTests(async () => { throw new Error("暂不可用"); });
    await t.message(); await followContexts(t.app); expect(await t.queued()).toHaveLength(2);
  });
  it("预筛失败选 skip 时推进游标，记录跳过原因，不排事项跟进", async () => {
    const t = await setup();
    t.app.config.ai.decision.tasks = { follow: { onNoJudge: "skip" } };
    const { r } = await t.processing();
    await run(t.app.db, "update runs set status='done' where id=?", r.id);
    await finishFollow(t.app, r);
    t.app.config.ai.providers = [{ id: "decision", name: "决策", kind: "openai", backends: [] }];
    t.app.config.ai.decision.provider = "decision";
    setKey(t.app.home, "decision", "example-key");
    setDecisionFetchForTests(async () => { throw new Error("决策模型超时"); });
    await t.message();
    await followContexts(t.app);
    expect(await t.queued()).toHaveLength(1);
    expect((await flowView(t.app, t.item.id)).follow[0]).toMatchObject({ line: 3, pending: 0 });
    expect(await all(t.app.db, "select outcome from flow_signals where type='context.batch'")).toContainEqual({ outcome: "没判断出要不要跟进，按设置跳过" });
  });
  it("工具只接受本次运行的事项、批次内的行和这件事的阶段，且只给 item-follow", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    const a = { item: t.item.id, type: "scope" as const, summary: "小王提出退运费", refs: [ref], stages: ["code"] };
    await expect(() => noteItemChange(t.app, r.id, { ...a, item: "other" })).rejects.toThrow();
    await expect(() => noteItemChange(t.app, r.id, { ...a, refs: [`src:${t.src.id}#L1`] })).rejects.toThrow("这一批");
    await expect(() => noteItemChange(t.app, r.id, { ...a, stages: ["other"] })).rejects.toThrow("阶段");
    const other = await upsertSource(t.app, { spaceId: "personal", kind: "doc", uri: "doc:other", title: "另一份", text: "内容" });
    await expect(() => noteItemChange(t.app, r.id, { ...a, refs: [`src:${other.id}#L1`] })).rejects.toThrow("这一批");
    const ctx: ToolContext = { app: t.app, runId: r.id, spaceId: "personal", spaces: ["personal"], tools: null, actor: "agent", userId: "owner", role: "item-follow" };
    expect((await callTool({ ...ctx, role: "assistant" }, "note_item_change", a)).isError).toBe(true);
    expect((await callTool({ ...ctx, writable: [] }, "note_item_change", a)).isError).toBe(true);
    expect((await callTool(ctx, "note_item_change", a)).isError).toBe(false);
    expect(loadRole("item-follow", t.app)).toMatchObject({ writes: false, tools: ["read_item", "read_source", "req_read", "read_findings", "revise_source_finding", "list_items", "note_item_change", "settle_items", "stay_quiet"] });
    expect(loadRole("assistant", t.app).tools).not.toContain("note_item_change");
  });
  it("info 只记，不通知、不提问；读事项和流程视图都带变化及订阅", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: "小王同步了进度", refs: [ref] });
    const before = (await all(t.app.db, "select id from notifications")).length;
    await finishFollow(t.app, r); await finishFollow(t.app, r);
    expect(await listAsks(t.app, { runId: r.id })).toHaveLength(0);
    expect(await all(t.app.db, "select id from notifications")).toHaveLength(before);
    const read = await callTool({ userId: "owner", app: t.app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" }, "read_item", { item_id: t.item.id });
    expect(JSON.parse(read.text).flow.changes[0]).toMatchObject({ type: "info", status: "noted", refs: [ref] });
    expect((await flowView(t.app, t.item.id)).follow[0]).toMatchObject({ line: 2, pending: 0 });
    expect((await one<{ outcome: string }>(t.app.db, "select outcome from flow_signals where type='context.batch'"))!.outcome).toBe("记了 1 条变化，问了本人 0 条");
  });
  it("deadline 校验 due，更新截止时间、带引用记时间线，同一变化只通知一次", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    const a = { item: t.item.id, type: "deadline" as const, summary: "小王说改到十二月二日", refs: [ref] };
    for (const due of [undefined, "明天", "2026-02-30", "2026-12-02T09:00:00"]) await expect(() => noteItemChange(t.app, r.id, { ...a, due })).rejects.toThrow("due");
    await noteItemChange(t.app, r.id, { ...a, due: "2026-12-02" }); await noteItemChange(t.app, r.id, { ...a, due: "2026-12-02" });
    expect((await getItem(t.app, t.item.id)).dueAt).toBe("2026-12-02");
    // Moved later: only on the notice list and the timeline, no push (an earlier one due within a day is put to the owner).
    const notices = await all<{ body: string }>(t.app.db, "select body from notifications where json_extract(context,'$.runId')=? and json_extract(context,'$.urgency')='silent'", r.id);
    expect(notices).toHaveLength(1);
    expect(notices[0].body).toContain("2026-12-01 → 2026-12-02");
    expect(notices[0].body).toContain(ref);
    expect(notices[0].body).toContain("小王说改到十二月二日");
    expect(await listAsks(t.app, { runId: r.id })).toHaveLength(0);
    expect((await one<{ source_refs: string }>(t.app.db, "select source_refs from item_events where run_id=? and source_refs!='[]'", r.id))!.source_refs).toContain(ref);
    expect((await recentChanges(t.app, t.item.id))[0].status).toBe("merged");
    const first = (await recentChanges(t.app, t.item.id))[0].id;
    await run(t.app.db, "update runs set status='failed' where id=?", r.id);
    await followContexts(t.app);
    const retry = (await t.queued()).find((next) => next.id !== r.id)!;
    await run(t.app.db, "update runs set status='running' where id=?", retry.id);
    expect((await noteItemChange(t.app, retry.id, { ...a, due: "2026-12-02" })).id).toBe(first);
    await finishFollow(t.app, await getRun(t.app, retry.id));
    expect(await recentChanges(t.app, t.item.id)).toHaveLength(1);
    expect(await all(t.app.db, "select id from notifications where json_extract(context,'$.urgency')='silent' and title like '%截止时间变了' ")).toHaveLength(1);
  });
  async function oldDeadlineCard(t: Awaited<ReturnType<typeof setup>>, r: Awaited<ReturnType<typeof getRun>>, ref: string) {
    const due = "2026-12-05";
    const proposal = (await recordChange(t.app, { itemId: t.item.id, type: "deadline", origin: "follow", summary: "小李提出延到十二月五日", refs: [ref], runId: r.id, due }))!;
    const ask = await createAsk(t.app, { runId: r.id, userId: "owner", question: "改截止时间吗？", options: [{ label: "改成这个时间" }, { label: "不改" }],
      context: { handler: "item-follow", itemId: t.item.id, startedAt: (r.input.batch as { startedAt: string }).startedAt, changes: [proposal.id] } });
    await run(t.app.db, "update item_changes set status='asked',ask_id=? where id=?", ask.id, proposal.id);
    return { proposal, ask };
  }
  it("改期卡发完后手工改了再改回，同样的日期也要按新修订重新判断", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    const { ask } = await oldDeadlineCard(t, r, ref);
    await upsertItem(t.app, t.item.id, { dueAt: "2026-12-07" }, "user");
    await upsertItem(t.app, t.item.id, { dueAt: "2026-12-01" }, "user");
    await expect(answerAsk(t.app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow("已有新的决定");
    expect((await getAsk(t.app, ask.id)).status).toBe("pending");
    expect((await getItem(t.app, t.item.id)).dueAt).toBe("2026-12-01");
    await answerAsk(t.app, ask.id, { choice: 1, by: "owner" });
  });

  it("原话改过或依据已失效的改期卡不能采纳，追加无关聊天不会撤掉有效卡片", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    const { ask } = await oldDeadlineCard(t, r, ref);
    await t.message();
    await run(t.app.db, "update sources set text=? where id=?", "原来的需求\n撤回改期\n补充", t.src.id);
    await expect(answerAsk(t.app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow("依据已变");
    expect((await getItem(t.app, t.item.id)).dueAt).toBe("2026-12-01");
  });

  it("原话早于后来的手动决定，即使在之后才处理，也不能回填旧日期", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    await upsertItem(t.app, t.item.id, { dueAt: "2026-12-12" }, "user");
    const later = await noteItemChange(t.app, r.id, { item: t.item.id, refs: [ref], type: "deadline", due: "2026-12-04", summary: "旧消息提到四号交付" });
    expect(later.status).toBe("dismissed");
    expect((await getItem(t.app, t.item.id)).dueAt).toBe("2026-12-12");
  });

  it.each([0, 1])("已经发出的旧改期卡仍能回答 %s", async (choice) => {
    const t = await setup(); const { r, ref } = await t.processing();
    const { proposal, ask } = await oldDeadlineCard(t, r, ref);
    await expect(settleChange(t.app, t.item.id, proposal.id, "split", "owner")).rejects.toThrow("改或不改");
    await expect(answerAsk(t.app, ask.id, { choice, by: "other" })).rejects.toThrow("本人");
    if (choice === 0) await t.message("user", 0, "另外一条进展");
    if (choice === 0) await answerAsk(t.app, ask.id, { choice, by: "owner" });
    else await settleChange(t.app, t.item.id, proposal.id, "dismiss", "owner");
    expect(await getAsk(t.app, ask.id)).toMatchObject({ status: "answered", choice });
    expect((await recentChanges(t.app, t.item.id)).find(c => c.id === proposal.id)!.status).toBe(choice === 0 ? "merged" : "dismissed");
    expect((await getItem(t.app, t.item.id)).dueAt).toBe(choice === 0 ? "2026-12-05" : "2026-12-01");
    expect(await all(t.app.db, "select id from notifications where title like '%截止时间变了'")).toHaveLength(0);
  });
  it("新时间与当前截止时间一致时只记账", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    const result = await noteItemChange(t.app, r.id, { item: t.item.id, type: "deadline", due: "2026-12-01", summary: "小李说十二月一日上线", refs: [ref] });
    await finishFollow(t.app, r);
    expect(result.status).toBe("merged");
    expect(await listAsks(t.app, { runId: r.id })).toHaveLength(0);
    expect(await all(t.app.db, "select id from notifications where title like '%截止时间变了'")).toHaveLength(0);
  });
  it("改期时收回已经被取代的旧卡片", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    const { proposal, ask } = await oldDeadlineCard(t, r, ref);
    await finishFollow(t.app, r); await run(t.app.db, "update runs set status='done' where id=?", r.id);
    const said = await t.message("owner", 0, "延到十二月八日");
    await followContexts(t.app);
    const next = (await t.queued()).find((q) => q.id !== r.id)!;
    await run(t.app.db, "update runs set status='running' where id=?", next.id);
    await noteItemChange(t.app, next.id, { item: t.item.id, type: "deadline", summary: "本人定了延到十二月八日", refs: [said], due: "2026-12-08", decided: true });
    expect((await getItem(t.app, t.item.id)).dueAt).toBe("2026-12-08");
    expect((await recentChanges(t.app, t.item.id)).find((c) => c.id === proposal.id)!.status).toBe("dismissed");
    expect((await getAsk(t.app, ask.id)).status).toBe("cancelled");
    await finishFollow(t.app, await getRun(t.app, next.id));
    expect(await listAsks(t.app, { runId: next.id })).toHaveLength(0);
    // The time the item already has is not asked about again.
    await expect(settleChange(t.app, t.item.id, proposal.id, "merge", "owner")).rejects.toThrow("处理过");
  });
  it.each([0, 1, 2])("已完成阶段的范围变化，等待本人选 %s 后才处理", async (choice) => {
    const t = await setup();
    await ownerAction(t.app, t.item.id, "code", "done", "编码已完", "owner"); await ownerAction(t.app, t.item.id, "verify", "done", "验证已完", "owner");
    const { r, ref } = await t.processing();
    const change = await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: "小王提出运费也要退", detail: "原来只退商品款；小王提出还退运费，尚未同意", stages: ["code", "verify"], refs: [ref] });
    expect((await getStage(t.app, t.item.id, "code")).state).toBe("done");
    await finishFollow(t.app, r);
    const ask = (await listAsks(t.app, { runId: r.id }))[0];
    expect(ask.question).toContain("编码（已完成）"); expect(ask.question).toContain(ref);
    await expect(answerAsk(t.app, ask.id, { choice, by: "other" })).rejects.toThrow("本人");
    expect((await getAsk(t.app, ask.id)).status).toBe("pending");
    await answerAsk(t.app, ask.id, { choice, by: "owner" });
    expect((await recentChanges(t.app, t.item.id)).find((c) => c.id === change.id)!.status).toBe(["merged", "split", "dismissed"][choice]);
    if (choice === 0) {
      expect(await getStage(t.app, t.item.id, "code")).toMatchObject({ state: "doing", control: { feedback: expect.stringContaining("小王提出运费也要退") } });
      expect((await getStage(t.app, t.item.id, "verify")).state).toBe("stale");
    } else if (choice === 1) {
      const created = (await one<{ id: string; detail: string }>(t.app.db, "select id,detail from items where id!=?", t.item.id))!;
      expect(created.detail).toContain(ref);
      expect(await one(t.app.db, "select ref from item_materials where item_id=? and kind='source'", created.id)).toEqual({ ref: t.src.id });
      expect((await getStage(t.app, t.item.id, "code")).state).toBe("done");
    } else expect((await getStage(t.app, t.item.id, "code")).state).toBe("done");
  });
  it("并进运行阶段时，新任务带返工反馈及最近变化；未开始阶段的变化不提问", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "blocker", summary: "小王说测试账号还没到", stages: ["verify"], refs: [ref] });
    await finishFollow(t.app, r); expect(await listAsks(t.app, { runId: r.id })).toHaveLength(0);
    // Switch the next carrier to a run in the saved per-item definition, as if that flow began with it.
    const f = JSON.parse((await one<{ definition: string }>(t.app.db, "select definition from item_flows where item_id=?", t.item.id))!.definition);
    f.stages[1].by = { run: {} };
    await run(t.app.db, "update item_flows set definition=? where item_id=?", JSON.stringify(f), t.item.id);
    await ownerAction(t.app, t.item.id, "code", "done", "编码已完", "owner");
    const stageRun = await getRun(t.app, (await getStage(t.app, t.item.id, "verify")).control.runId!);
    expect(stageRun.input.task).toContain("## 最近的变化"); expect(stageRun.input.task).toContain("小王说测试账号还没到");
  });
  it("同一批最多三张卡片，第三张的多条变化逐条选择", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    for (let i = 0; i < 5; i++) await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: `小王提出第 ${i + 1} 项`, stages: ["code"], refs: [ref] });
    await finishFollow(t.app, r); await finishFollow(t.app, r);
    const asks = await listAsks(t.app, { runId: r.id }); expect(asks).toHaveLength(3);
    const form = asks.find((a) => a.ui?.fields?.length)!; expect(form.ui!.fields).toHaveLength(3);
    const fields = form.ui!.fields!;
    await answerAsk(t.app, form.id, { by: "owner", value: Object.fromEntries(fields.map((f, i) => [f.id, i === 0 ? "另开一件事" : "不用管"])) });
    expect((await recentChanges(t.app, t.item.id)).filter((c) => c.status === "split")).toHaveLength(1);
    expect((await recentChanges(t.app, t.item.id)).filter((c) => c.status === "dismissed")).toHaveLength(2);
  });
  it("结束后不跟进，也拒绝尚未回答的变化卡片；重启从新末尾开始", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "decision", summary: "本人确定补运费", stages: ["code"], refs: [ref] });
    await finishFollow(t.app, r); const ask = (await listAsks(t.app, { runId: r.id }))[0];
    await run(t.app.db, "update runs set status='done' where id=?", r.id);
    await stopFlow(t.app, t.item.id, "owner"); await t.message(); await followContexts(t.app);
    expect(await t.queued()).toHaveLength(1); expect((await flowView(t.app, t.item.id)).follow).toEqual([]);
    await expect(answerAsk(t.app, ask.id, { choice: 0, by: "owner" })).rejects.toThrow("流程");
    await startFlow(t.app, t.item.id, "demo", owner); await followContexts(t.app);
    expect(await t.queued()).toHaveLength(1); expect((await flowView(t.app, t.item.id)).follow[0].pending).toBe(0);
  });
  it("文档与会议仅跟关联后的更新；飞书会话通过 external_id 落到聊天材料", async () => {
    const t = await setup();
    const doc = await upsertSource(t.app, { spaceId: "personal", kind: "meeting", uri: "meeting:demo", title: "示例讨论", text: "原会议内容" });
    const thread = await createThread(t.app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_example#omt_demo" });
    await addMaterials(t.app, t.item.id, [{ kind: "source", ref: doc.id }, { kind: "conversation", ref: thread.id }], "owner");
    await followContexts(t.app); expect((await flowView(t.app, t.item.id)).follow).toHaveLength(2);
    const before = (await flowView(t.app, t.item.id)).follow.find((s) => s.sourceId === doc.id)!;
    expect(before.pending).toBe(0);
    await run(t.app.db, "update sources set text='本人确认退款方案',updated_at=? where id=?", new Date(Date.now() + 1000).toISOString(), doc.id);
    await followContexts(t.app); expect(await t.queued()).toHaveLength(0);
    await followContexts(t.app, new Date(Date.now() + 21 * 60000)); expect(await t.queued()).toHaveLength(1);
    const r = (await t.queued())[0]; await run(t.app.db, "update runs set status='running' where id=?", r.id);
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: "会议确认方案", refs: [`src:${doc.id}#L1`] });
    await finishFollow(t.app, await getRun(t.app, r.id)); expect((await flowView(t.app, t.item.id)).follow.find((s) => s.sourceId === doc.id)!.pending).toBe(0);
  });
  it("普通会话忽略助手；多行消息引用实际转录行号", async () => {
    const t = await setup(); const c = await createThread(t.app, { userId: "owner", spaceId: "personal", channel: "web" });
    await addMessage(t.app, c.id, "user", "历史\n第二行"); await addMessage(t.app, c.id, "assistant", "已知道");
    await addMaterials(t.app, t.item.id, [{ kind: "conversation", ref: c.id }], "owner");
    await followContexts(t.app);
    const source = (await one<{ id: string }>(t.app.db, "select id from sources where uri=?", `conversation:${c.id}`))!;
    await addMessage(t.app, c.id, "assistant", "助手的新进展"); await followContexts(t.app); expect(await t.queued()).toHaveLength(0);
    t.app.config.flows.follow.maxMessages = 1;
    await addMessage(t.app, c.id, "user", "本人决定\n再加运费");
    await addMessage(t.app, c.id, "user", "提出另一个想法，尚未同意", null, { speaker: "小王" });
    await followContexts(t.app);
    const r = (await t.queued())[0], task = String(r.input.task);
    const citation = new RegExp(`src:${source.id}#L(\\d+)`).exec(task)!;
    const line = Number(citation[1]); expect((await sourceText(t.app, source.id)).split("\n")[line - 1]).toContain("本人");
    expect(task).toContain("再加运费"); expect(task).not.toContain("助手的新进展");
    expect(task).toContain("小王：提出另一个想法，尚未同意");
    expect(task).not.toContain("本人：提出另一个想法");
  });
  it("成功后到达的新消息保留到下一批；没变化也记一次批次结局", async () => {
    const t = await setup(); const { r } = await t.processing();
    await t.message(); await finishFollow(t.app, r); await run(t.app.db, "update runs set status='done' where id=?", r.id);
    expect((await flowView(t.app, t.item.id)).follow[0].pending).toBe(1);
    await followContexts(t.app); expect(await t.queued()).toHaveLength(2);
    expect((await one<{ outcome: string }>(t.app.db, "select outcome from flow_signals where json_extract(keys,'$.runId')=?", r.id))!.outcome).toBe("看过，没有变化");
  });
});

describe("材料查找、文档的新行和在事项页逐条处理", () => {
  const later = (ms: number) => new Date(Date.now() + ms).toISOString();
  it("只关联了飞书会话时，跟的是那个群的聊天材料", async () => {
    const t = await setup();
    await run(t.app.db, "delete from item_materials where item_id=? and kind='source'", t.item.id);
    const thread = await createThread(t.app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_example#omt_demo" });
    await addMaterials(t.app, t.item.id, [{ kind: "conversation", ref: thread.id }], "owner");
    await followContexts(t.app);
    expect((await flowView(t.app, t.item.id)).follow.map((f) => f.sourceId)).toEqual([t.src.id]);
    t.app.config.flows.follow.enabled = false;
    expect((await flowView(t.app, t.item.id)).follow).toEqual([]);
  });
  it("文档更新后只交以前没有的行；只删行不起运行", async () => {
    const t = await setup();
    const doc = await upsertSource(t.app, { spaceId: "personal", kind: "doc", uri: "doc:plan", title: "退款方案", text: "退商品款\n七天内原路退回" });
    await addMaterials(t.app, t.item.id, [{ kind: "source", ref: doc.id }], "owner");
    await followContexts(t.app);
    await run(t.app.db, "update sources set text=?,updated_at=? where id=?", "退商品款\n七天内原路退回\n部分发货的运费也退", later(1000), doc.id);
    await followContexts(t.app, new Date(Date.now() + 21 * 60000));
    const r = (await t.queued())[0], task = String(r.input.task);
    expect(task).toContain(`[src:${doc.id}#L3] 部分发货的运费也退`);
    expect(task).not.toContain(`[src:${doc.id}#L1]`);
    await run(t.app.db, "update runs set status='running' where id=?", r.id);
    await expect(() => noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: "旧的一行", refs: [`src:${doc.id}#L1`] })).rejects.toThrow("这一批");
    await noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: "文档写明运费也退", refs: [`src:${doc.id}#L3`] });
    await finishFollow(t.app, await getRun(t.app, r.id)); await run(t.app.db, "update runs set status='done' where id=?", r.id);
    await run(t.app.db, "update sources set text=?,updated_at=? where id=?", "退商品款\n部分发货的运费也退", later(2000), doc.id);
    await followContexts(t.app, new Date(Date.now() + 42 * 60000));
    expect(await t.queued()).toHaveLength(1);
    expect((await flowView(t.app, t.item.id)).follow.find((f) => f.sourceId === doc.id)!.pending).toBe(0);
  });
  it("在事项页逐条处理：单条的卡片随之回答，多条的卡片处理完才撤回，只限本人", async () => {
    const t = await setup(); const { r, ref } = await t.processing();
    for (let i = 0; i < 5; i++) await noteItemChange(t.app, r.id, { item: t.item.id, type: "scope", summary: `小王提出第 ${i + 1} 项`, stages: ["code"], refs: [ref] });
    for (let i = 0; i < 8; i++) await noteItemChange(t.app, r.id, { item: t.item.id, type: "info", summary: `同步第 ${i + 1} 条进度`, refs: [ref] });
    await finishFollow(t.app, r);
    const asks = await listAsks(t.app, { runId: r.id }), form = asks.find((a) => a.ui?.fields?.length)!, single = asks.find((a) => !a.ui?.fields?.length)!;
    // The page lists every change that waits for the owner, however many newer ones there are.
    const shown = (await flowView(t.app, t.item.id)).changes;
    expect(shown.filter((c) => c.status === "asked")).toHaveLength(5);
    const alone = shown.find((c) => c.askId === single.id)!, grouped = shown.filter((c) => c.askId === form.id);
    await expect(settleChange(t.app, t.item.id, alone.id, "dismiss", "other")).rejects.toThrow("本人");
    await settleChange(t.app, t.item.id, alone.id, "dismiss", "owner");
    expect(await getAsk(t.app, single.id)).toMatchObject({ status: "answered", choice: 2 });
    await expect(settleChange(t.app, t.item.id, alone.id, "merge", "owner")).rejects.toThrow("处理过");
    await settleChange(t.app, t.item.id, grouped[0].id, "split", "owner");
    expect((await getAsk(t.app, form.id)).status).toBe("pending");
    await settleChange(t.app, t.item.id, grouped[1].id, "dismiss", "owner");
    await settleChange(t.app, t.item.id, grouped[2].id, "merge", "owner");
    expect((await getAsk(t.app, form.id)).status).toBe("cancelled");
    expect((await getStage(t.app, t.item.id, "code")).control.feedback).toContain("小王提出第");
    const last = (await flowView(t.app, t.item.id)).changes.filter((c) => c.status === "asked");
    expect(last).toHaveLength(1);
    const server = await startServer(t.app, { port: 0, quiet: true });
    try {
      const url = `/api/items/${t.item.id}/flow/changes/${last[0].id}`;
      expect((await server.inject({ method: "POST", url, payload: { choice: "later" } })).statusCode).toBe(400);
      const res = await server.inject({ method: "POST", url, payload: { choice: "dismiss" } });
      expect(res.statusCode).toBe(200);
      expect((res.json().changes as { id: string; status: string }[]).find((c) => c.id === last[0].id)!.status).toBe("dismissed");
    } finally { await server.close(); }
  });
});
