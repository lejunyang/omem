import { seqMap } from "../../../src/core/seq.ts";
import { owner, appFor, yaml, stage, setup, done, oldOwnerAsk } from "./flow-fixture.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { decide, decisionReady } from "../../../src/kernel/asks/decision.ts";
import { answerAsk, createAsk, getAsk } from "../../../src/kernel/asks/asks.ts";
import { createRun, getRun, setRunOutput } from "../../../src/kernel/agent/run/runs.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { addLocalMaterials } from "../../../src/context/items/work/materials.ts";
import { itemEvents, upsertItem } from "../../../src/context/items/store.ts";
import { flowSchema, flowsFor, listFlows, parseFlow, readFlow, removeFlow, saveFlow, seedBuiltinFlows } from "../../../src/loops/flows/definitions.ts";
import { advance, flowReminders, flowStageCards, flowView, ownerAction, reopenStage, reportStage, startFlow, stopFlow } from "../../../src/loops/flows/engine.ts";
import { changeStage, getStage, itemFlow, progress, stageLog } from "../../../src/loops/flows/store.ts";
import { artifactInbox, collectInbox } from "../../../src/kernel/agent/run/artifacts.ts";

describe("流程定义", () => {
  it("填默认前提，允许显式并行，拒绝向后或循环前提及重复 id", () => {
    const f = parseFlow(yaml([stage("a"), stage("b"), stage("c", { needs: [] })]));
    expect(f.stages.map((s) => s.needs)).toEqual([[], ["a"], []]);
    expect(f.stages[0]).toMatchObject({ gate: "auto", fixed: false });
    expect(() => parseFlow(yaml([stage("a", { needs: ["b"] }), stage("b")]))).toThrow("更早");
    expect(() => parseFlow(yaml([stage("a"), stage("a")]))).toThrow("不能重复");
    expect(() => parseFlow(yaml([]))).toThrow("至少");
    expect(() => parseFlow(yaml(Array.from({ length: 21 }, (_, i) => stage(`s${i}`))))).toThrow("最多");
  });
  it("拒绝未知承担者、run 信号与插件对象，并给出原因", () => {
    for (const by of [{ object: "pipeline" }, "unknown"]) expect(() => parseFlow(yaml([stage("a", { by })]))).toThrow("后续阶段");
    expect(() => parseFlow(yaml([stage("a", { done: { signal: "git.pushed" } })]))).toThrow("owner 或 wait");
    expect(() => parseFlow(yaml([stage("a", { done: { object: "deployment", status: "succeeded" } })]))).toThrow("后续阶段");
    expect(() => parseFlow(yaml([stage("a")], { for: { kinds: ["task"] } }))).toThrow("todo");
    expect(() => parseFlow(yaml([stage("a", { note: "长".repeat(1001) })]))).toThrow("1000");
  });
  it("按类型与空间选流程，保留无效文件的问题和原文", async () => {
    const app = await appFor();
    await saveFlow(app, yaml([stage("a")], { for: { kinds: ["todo"], spaces: ["personal"] } }), "user");
    expect(await flowsFor(app, { kind: "todo", spaceId: "personal" })).toHaveLength(1);
    expect(await flowsFor(app, { kind: "waiting", spaceId: "personal" })).toEqual([]);
    expect(await flowsFor(app, { kind: "todo", spaceId: "other" })).toEqual([]);
    writeFileSync(join(app.libraryDir, "_flows", "broken.yaml"), "stages: [");
    expect(listFlows(app).find((f) => f.id === "broken")).toMatchObject({ raw: "stages: [", definition: null, problem: expect.stringContaining("YAML") });
    await expect(() => readFlow(app, "../demo")).rejects.toThrow("不合法");
    await removeFlow(app, "demo");
    await expect(() => readFlow(app, "demo")).rejects.toThrow("没有流程");
  });
  it("内置文件只补缺，缺目录与空目录均可启动", async () => {
    const app = await appFor(), root = join(app.home, "package"), dir = join(root, "flows", "library");
    expect(seedBuiltinFlows(app, root)).toEqual([]);
    mkdirSync(dir, { recursive: true });
    expect(seedBuiltinFlows(app, root)).toEqual([]);
    writeFileSync(join(dir, "demo.yaml"), yaml([stage("a")]));
    expect(seedBuiltinFlows(app, root)).toEqual(["demo"]);
    const own = yaml([stage("owner", { by: "owner" })]);
    await saveFlow(app, own, "user");
    expect(seedBuiltinFlows(app, root)).toEqual([]);
    expect(readFileSync(join(app.libraryDir, "_flows", "demo.yaml"), "utf8")).toBe(own);
  });
  it("旧配置得到独立默认值", async () => {
    const a = await appFor(), b = await appFor();
    a.config.flows.autoAdvance = 9;
    expect(b.config.flows).toEqual({ commits: { enabled: true, quietMinutes: 30 }, autoAdvance: 3, staleDays: 2, idleRounds: 3, gateLadder: { enabled: true, after: 5 }, follow: { enabled: true, quietMinutes: 20, maxMessages: 30, maxRunsPerDay: 12, gapMinutes: 60 } });
    expect(flowSchema.safeParse({ id: "demo", name: "示例", stages: [stage("a")] }).success).toBe(true);
  });
});

describe("阶段推进", () => {
  it("阶段的任务只带事项的摘要：说明过长截断、材料只列最近的十几份，其余提示用 read_item 看", async () => {
    const app = await appFor();
    const item = await upsertItem(app, undefined, { title: "示例商城退款", detail: `最新：按行退款已提测。${"很早以前的过程记录。".repeat(600)}`, spaceId: "personal" }, "user");
    const runs = await seqMap(Array.from({ length: 20 }), async (_, i) => (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: `第 ${i + 1} 次交办` })).id);
    await addLocalMaterials(app, item.id, runs.map((ref) => ({ kind: "run" as const, ref })), item.userId);
    await saveFlow(app, yaml([stage("a")]), "user");
    await startFlow(app, item.id, "demo", owner);
    const task = (await getRun(app, (await getStage(app, item.id, "a")).by!)).input.task as string;
    expect(task).toContain("最新：按行退款已提测");
    expect(task).toContain("完整的用 read_item 看");
    expect(task).toContain("第 20 次交办");
    expect(task).not.toContain("第 1 次交办");
    expect(task).toContain("另有 8 份较早的材料");
    expect(task.length).toBeLessThan(4000);
  });
  it("顺序推进，定义复制，任务复用事项材料并注明技能、完成工具与触发方式", async () => {
    const { app, item, s } = await setup([stage("a", { note: "调查需求。保留依据", by: { run: { skill: "demo-skill" } } }), stage("b"), stage("c", { by: "owner" })]);
    expect(await s("a")).toMatchObject({ state: "doing", attempt: 1 });
    expect((await s("b")).state).toBe("pending");
    const r = await getRun(app, (await s("a")).by!);
    expect(r).toMatchObject({ kind: "flow-stage", trigger: { via: "flow", source: { kind: "flow", id: "demo" } }, input: { skill: "demo-skill", itemId: item.id } });
    expect(r.input.task).toContain("所属事项"); expect(r.input.task).toContain("stage_report"); expect(r.input.task).toContain("2026-12-01");
    await saveFlow(app, yaml([stage("new")]), "user");
    expect((await itemFlow(app, item.id))!.definition.stages[0].id).toBe("a");
    await expect(startFlow(app, item.id, "demo", owner)).rejects.toThrow("已经");
    await done(app, item.id, "a"); expect((await s("b")).state).toBe("doing");
    await done(app, item.id, "b"); expect(await s("c")).toMatchObject({ state: "doing", by: "owner" });
    expect((await s("c")).askId).toBeNull();
    await ownerAction(app, item.id, "c", "done", undefined, "owner");
    expect((await itemFlow(app, item.id))!.endedAt).toBeTruthy();
    expect(await one(app.db, "select status from items where id=?", item.id)).toMatchObject({ status: "open" });
    const n = (await all(app.db, "select * from notifications where title=?", item.title)).length;
    await advance(app, item.id); expect(await all(app.db, "select * from notifications where title=?", item.title)).toHaveLength(n);
    expect((await itemEvents(app, item.id)).filter((e) => e.kind === "stage").length).toBe((await stageLog(app, item.id)).length);
  });
  it("同一前提的两个阶段都开始，跳过满足后继", async () => {
    const { app, item, s } = await setup([stage("a"), stage("b", { needs: ["a"] }), stage("c", { needs: ["a"] })]);
    await reportStage(app, item.id, "a", { state: "skip", note: "这次已有需求" }, { actor: "assistant" });
    expect((await s("a")).state).toBe("skipped"); expect((await s("b")).state).toBe("doing"); expect((await s("c")).state).toBe("doing");
  });
  it("条件由决策模型判否时跳过，并记概率", async () => {
    vi.mocked(decisionReady).mockResolvedValue(true);
    vi.mocked(decide).mockResolvedValue({ choice: "no", probabilities: { no: 0.95, yes: 0.05 }, confidence: null, by: "测试模型" });
    const { app, item, s } = await setup([stage("a", { when: "这次跨模块吗" }), stage("b")]);
    expect((await s("a")).state).toBe("skipped"); expect((await s("b")).state).toBe("doing");
    expect((await stageLog(app, item.id)).some((l) => l.note.includes("0.95"))).toBe(true);
    expect(decide).toHaveBeenCalledTimes(1);
  });
  it("未配模型或模型失败都问本人，yes 重开后不重复判断", async () => {
    const { app, item, s } = await setup([stage("a", { when: "需要方案吗", by: "wait" })]);
    expect((await s("a")).state).toBe("gated"); expect((await getAsk(app, (await s("a")).askId!)).question).toContain("这一段要做吗");
    await answerAsk(app, (await s("a")).askId!, { choice: 0, by: "owner" }); expect((await s("a")).state).toBe("doing");
    await reopenStage(app, item.id, "a", "范围变化", [], owner); expect((await s("a")).state).toBe("doing"); expect((await s("a")).askId).toBeNull();
    vi.mocked(decisionReady).mockResolvedValue(true); vi.mocked(decide).mockRejectedValue(new Error("不可用"));
    const second = await setup([stage("a", { when: "需要方案吗" })]);
    expect((await second.s("a")).state).toBe("gated");
  });
  it("关卡上只写一句话不点按钮：按这句话开始这一段", async () => {
    const { app, item, s } = await setup([stage("a", { gate: "confirm" })]);
    expect((await s("a")).state).toBe("gated");
    await answerAsk(app, (await s("a")).askId!, { text: "先只看退款列表页，别动结算", by: "owner" });
    expect((await s("a")).state).toBe("doing");
    expect((await stageLog(app, item.id)).some((l) => l.note.includes("先只看退款列表页"))).toBe(true);
  });
  it("confirm 关卡只认提问对象和实际回答人都是本人", async () => {
    const { app, item, s } = await setup([stage("a", { gate: "confirm" })]);
    expect(await s("a")).toMatchObject({ state: "gated", attempt: 0 });
    await expect(answerAsk(app, (await s("a")).askId!, { choice: 0, by: "another" })).rejects.toThrow("本人"); expect((await s("a")).state).toBe("gated");
    // A forged question addressed to another person cannot consent for the item owner either.
    await run(app.db, "update asks set status='pending',user_id='another' where id=?", (await s("a")).askId!);
    await expect(answerAsk(app, (await s("a")).askId!, { choice: 0, by: "owner" })).rejects.toThrow("本人"); expect((await s("a")).state).toBe("gated");
    await ownerAction(app, item.id, "a", "confirm", undefined, "owner"); expect(await s("a")).toMatchObject({ state: "doing", attempt: 1 });
  });
  it("一轮里的阶段连着自己开始，不因为段数停下来问；并发推进不重复起运行", async () => {
    const { app, item, s } = await setup([stage("a"), stage("b"), stage("c")], { autoAdvance: 2 });
    await Promise.all([advance(app, item.id), advance(app, item.id)]);
    expect((await s("a")).attempt).toBe(1);
    await done(app, item.id, "a"); await done(app, item.id, "b");
    expect(await s("c")).toMatchObject({ state: "doing", askId: null }); expect((await itemFlow(app, item.id))!.autoStreak).toBe(3);
    expect(await all(app.db, "select id from asks")).toEqual([]);
  });
  it("以前因为连着自己开始了几段而发的开始确认，下次推进时收回并开始；按定义要确认的不动", async () => {
    const { app, item, s } = await setup([stage("a"), stage("b"), stage("c", { gate: "confirm" })], { autoAdvance: 20 });
    await done(app, item.id, "a");
    // What the counting version left behind: "b" asked to start because of the count.
    const { stopRun } = await import("../../../src/kernel/agent/run/runs.ts");
    await stopRun(app, (await s("b")).control.runId!);
    const ask = await createAsk(app, { runId: null, userId: "owner", question: "「b」等你确认开始", options: [{ label: "开始" }, { label: "先别做" }, { label: "跳过这一段" }], allowText: true, context: { handler: "flow-stage", itemId: item.id, stageId: "b", startedAt: (await itemFlow(app, item.id))!.startedAt, round: 1, kind: "gate" } });
    await run(app.db, "update item_stages set state='gated',ask_id=?,waiting_on='owner',control=? where item_id=? and stage_id='b'", ask.id, JSON.stringify({ question: "gate", gateLimit: true }), item.id);
    await advance(app, item.id);
    expect((await getAsk(app, ask.id)).status).toBe("cancelled");
    expect(await s("b")).toMatchObject({ state: "doing", askId: null });
    await done(app, item.id, "b");
    expect(await s("c")).toMatchObject({ state: "gated", control: { gateLimit: false } });
    await advance(app, item.id); expect((await s("c")).state).toBe("gated");
  });
  it.each(["auto", "confirm"])("带依据重开已批准的阶段（关卡=%s）：自己开始的接着做，要确认的重做前再问", async gate => {
    const { app, item, s } = await setup([stage("prep"), stage("fix", { gate }), stage("verify"), stage("last")], { autoAdvance: 1 });
    await done(app, item.id, "prep");
    expect((await s("fix")).state).toBe(gate === "confirm" ? "gated" : "doing");
    if (gate === "confirm") await answerAsk(app, (await s("fix")).askId!, { choice: 0, by: "owner" });
    const evidence = [(await s("fix")).control.runId!];
    await done(app, item.id, "fix");
    const verify = (await s("verify")).control.runId!;
    const result = await callTool({ app, userId: "owner", actor: "agent", role: "assistant", runId: null, spaceId: "personal", spaces: ["personal"], tools: null },
      "stage_reopen", { item: item.id, stage: "fix", reason: "验证没有通过", refs: evidence });
    expect(result.isError).not.toBe(true);
    expect(await s("verify")).toMatchObject({ state: "stale", askId: null });
    expect((await getRun(app, verify)).status).toBe("cancelled");
    if (gate === "confirm") { expect((await s("fix")).state).toBe("gated"); return; }
    expect(await s("fix")).toMatchObject({ state: "doing", askId: null, attempt: 2 });
    await done(app, item.id, "fix");
    expect(await s("verify")).toMatchObject({ state: "doing", askId: null, attempt: 2 });
    await done(app, item.id, "verify");
    expect(await s("last")).toMatchObject({ state: "doing", askId: null });
  });
  it("完成要依据；done: confirm 被拒时带意见重跑，第三次拒绝后卡住", async () => {
    const plain = await setup([stage("a")]);
    await expect(reportStage(plain.app, plain.item.id, "a", { state: "done", note: "好了" }, { actor: "assistant" })).rejects.toThrow("依据");
    const { app, item, s } = await setup([stage("a", { done: "confirm" })]);
    for (let attempt = 1; attempt <= 3; attempt++) {
      expect((await s("a")).attempt).toBe(attempt);
      await reportStage(app, item.id, "a", { state: "done", note: "已交材料" }, { actor: "assistant", runId: (await s("a")).by! });
      expect((await s("a")).state).toBe("doing");
      await answerAsk(app, (await s("a")).askId!, { choice: 1, text: "补上边界情况", by: "owner" });
      if (attempt < 3) expect((await getRun(app, (await s("a")).by!)).input.task).toContain("补上边界情况");
    }
    expect((await s("a")).state).toBe("blocked"); expect((await s("a")).note).toContain("三次");
    await ownerAction(app, item.id, "a", "done", "本人已经核验", "owner"); expect((await s("a")).state).toBe("done");
  });
  it("跳过和拒绝必须补理由，单点按钮不会静默跳过", async () => {
    const { app, s } = await setup([stage("a", { gate: "confirm" })]);
    await answerAsk(app, (await s("a")).askId!, { choice: 2, by: "owner" });
    expect((await s("a")).state).toBe("gated"); expect((await getAsk(app, (await s("a")).askId!)).options).toEqual([]);
    await answerAsk(app, (await s("a")).askId!, { text: "这次不涉及", by: "owner" }); expect((await s("a")).state).toBe("skipped");
  });
  it.each(["done", "failed", "cancelled"])("运行 %s 未交结果会卡住，不自动重试", async (status) => {
    const { app, item, s } = await setup([stage("a")]); const runId = (await s("a")).by!;
    await run(app.db, "update runs set status=?,error='示例错误' where id=?", status, runId);
    await app.emit({ type: "run", runId, status }); await advance(app, item.id);
    expect(await s("a")).toMatchObject({ state: "blocked", attempt: 1 }); expect((await s("a")).note).toContain("没有交代结果：示例错误");
    await advance(app, item.id); expect((await s("a")).attempt).toBe(1);
  });
  it("重开沿传递依赖把 done 标待复核，跳过保持；对象直接复核，运行重跑", async () => {
    const { app, item, s } = await setup([stage("a"), stage("b"), stage("c"), stage("d", { by: "wait" })], { autoAdvance: 20 });
    await done(app, item.id, "a"); await done(app, item.id, "b");
    await reportStage(app, item.id, "c", { state: "skip", note: "不涉及" }, { actor: "assistant" });
    await reopenStage(app, item.id, "a", "前提改了", [], owner);
    expect((await s("b")).state).toBe("stale"); expect((await s("c")).state).toBe("skipped");
    await done(app, item.id, "a"); expect(await s("b")).toMatchObject({ state: "doing", attempt: 2 });
    await done(app, item.id, "b"); await ownerAction(app, item.id, "d", "done", "已核验", "owner");
    await ownerAction(app, item.id, "a", "reopen", "本人重开已结束流程", "owner"); expect((await itemFlow(app, item.id))!.endedAt).toBeNull();
  });
  it("停止撤回提问且结束后不再推进；本人自己暂停、停止不发进度卡", async () => {
    const { app, item, s } = await setup([stage("a", { gate: "confirm" })]);
    const ask = (await s("a")).askId!;
    await ownerAction(app, item.id, "a", "hold", undefined, "owner");
    expect((await getAsk(app, ask)).status).toBe("cancelled");
    await stopFlow(app, item.id, "owner"); expect((await itemFlow(app, item.id))!.endedAt).toBeTruthy();
    await advance(app, item.id); expect((await s("a")).state).toBe("gated");
    expect((await itemFlow(app, item.id))!.card).toBeFalsy();
  });
  it("提醒间隔从 2 天到 4 天，先别做重新计时", async () => {
    const { app, item, s } = await setup([stage("a", { gate: "confirm" })]);
    const since = Date.parse((await s("a")).since);
    const count = async () => (await all(app.db, "select * from notifications where link like '%/flow?stage=a' and json_extract(context,'$.urgency')='later'")).length;
    await flowReminders(app, new Date(since + 2 * 86400_000 - 1)); expect(await count()).toBe(0);
    await flowReminders(app, new Date(since + 2 * 86400_000)); expect(await count()).toBe(1);
    await flowReminders(app, new Date(since + 4 * 86400_000)); expect(await count()).toBe(1);
    await flowReminders(app, new Date(since + 6 * 86400_000)); expect(await count()).toBe(2);
    await ownerAction(app, item.id, "a", "hold", undefined, "owner"); expect((await s("a")).control.reminders).toBe(0);
    const heldAt = Date.parse((await s("a")).control.reminderAt!);
    await flowReminders(app, new Date(heldAt + 86400_000)); expect(await count()).toBe(2);
    expect((await s("a")).state).toBe("gated");
  });
});

describe("只有本人能定的事", () => {
  it("已到自动上限时，普通本人阶段只给一条进展、不建 ask；手动做完和显式关卡照常可用", async () => {
    const { app, item, s } = await setup([
      stage("prep", { by: "wait" }),
      stage("manual", { by: "owner", note: "抽查退款记录。做完点做完了。" }),
      stage("explicit", { by: "owner", gate: "confirm" }),
      stage("conditional", { by: "owner", when: "需要补发通知吗" }),
    ], { autoAdvance: 1 });
    await done(app, item.id, "prep");
    expect(await s("manual")).toMatchObject({ state: "doing", waitingOn: "owner", note: "等你：抽查退款记录", control: { question: "owner" } });
    expect(await all(app.db, "select id from asks")).toEqual([]);
    const notices = await all<{ body: string; urgency: string }>(app.db, "select body,json_extract(context,'$.urgency') urgency from notifications where json_extract(context,'$.entityId')=?", item.id);
    expect(notices).toEqual([{ body: expect.stringContaining("做完不用回来点"), urgency: "later" }]);
    expect(notices[0].body).not.toContain("做完点做完了");
    expect((await flowStageCards(app, item.id, "owner")).get("manual")).toMatchObject({ askId: null, title: "「manual」到你了" });
    await ownerAction(app, item.id, "manual", "done", "抽查通过", "owner");
    expect((await s("manual")).state).toBe("done");
    expect(await s("explicit")).toMatchObject({ state: "gated", control: { gateLimit: false } });
    const gate = await getAsk(app, (await s("explicit")).askId!);
    expect(gate.question).toContain("**这一段做什么**\n你来做。"); expect(gate.question).not.toContain("要你定的事");
    await answerAsk(app, gate.id, { by: "owner", choice: 0 });
    expect(await s("explicit")).toMatchObject({ state: "doing", waitingOn: "owner" });
    await ownerAction(app, item.id, "explicit", "done", undefined, "owner");
    expect((await getAsk(app, (await s("conditional")).askId!)).question).toContain("这一段要做吗？");
  });
  it("以前发出的本人阶段“开始吗”卡片被收回，直接轮到本人", async () => {
    const { app, item, s } = await setup([stage("prep", { by: "wait" }), stage("owner", { by: "owner" })]);
    const ask = await createAsk(app, { userId: "owner", runId: null, question: "轮到这一段了，开始吗？", options: [{ label: "开始" }], context: { handler: "flow-stage", itemId: item.id, stageId: "owner", startedAt: (await itemFlow(app, item.id))!.startedAt, kind: "gate" } });
    await run(app.db, "update item_stages set state='gated', ask_id=?, waiting_on='owner', control=? where item_id=? and stage_id='owner'", ask.id, JSON.stringify({ question: "gate", gateLimit: true }), item.id);
    await done(app, item.id, "prep");
    expect((await getAsk(app, ask.id)).status).toBe("cancelled");
    expect(await s("owner")).toMatchObject({ state: "doing", waitingOn: "owner", control: { question: "owner" } });
    expect((await s("owner")).askId).toBeNull();
  });
  it("已发出的旧做完卡仍能回答，显式完成确认仍发卡", async () => {
    const { app, item, s } = await setup([stage("manual", { by: "owner" }), stage("confirm", { by: "owner", done: "confirm" })]);
    const ask = await oldOwnerAsk(app, item.id, "manual");
    await advance(app, item.id);
    expect((await getAsk(app, ask.id)).status).toBe("pending");
    await answerAsk(app, ask.id, { by: "owner", choice: 0, text: "已查验" });
    expect(await s("manual")).toMatchObject({ state: "done", note: "已查验" });
    expect((await getAsk(app, (await s("confirm")).askId!)).status).toBe("pending");
  });
  it("上游重开收回下游的开始卡，等上游完成后再按原关卡重发", async () => {
    const { app, item, s } = await setup([stage("coding", { name: "编码", by: "wait" }), stage("verify", { gate: "confirm" })]);
    await done(app, item.id, "coding");
    const before = (await s("verify")).askId!;
    expect((await s("verify")).state).toBe("gated");
    await reopenStage(app, item.id, "coding", "按新稿改", [], owner);
    expect(await s("verify")).toMatchObject({ state: "pending", askId: null, note: "上游「编码」重开，收回了开始确认" });
    expect((await getAsk(app, before)).status).not.toBe("pending");
    const old = await createAsk(app, { userId: "owner", runId: null, question: "旧的开始确认", options: [{ label: "开始" }] });
    await run(app.db, "update item_stages set state='gated',ask_id=?,control=json_set(control,'$.question','gate') where item_id=? and stage_id='verify'", old.id, item.id);
    await advance(app, item.id);
    expect((await getAsk(app, old.id)).status).not.toBe("pending");
    await done(app, item.id, "coding");
    expect((await s("verify")).state).toBe("gated");
    expect((await s("verify")).askId).not.toBe(before);
    expect((await getAsk(app, (await s("verify")).askId!)).status).toBe("pending");
  });
  it("开始和本人操作不发进度卡，卡住等本人只发阶段操作卡，状态变化后撤回", async () => {
    const { app, item, s } = await setup([stage("a", { gate: "confirm" }), stage("b"), stage("c"), stage("d")]);
    const cards = () => all<{ id: string; body: string }>(app.db, "select id, body from notifications where json_extract(context, '$.entityId') = ?", item.id);
    expect(await cards()).toHaveLength(0);
    await ownerAction(app, item.id, "a", "confirm", undefined, "owner");
    expect(await cards()).toHaveLength(0);
    const agent = { actor: "assistant", userId: "owner" };
    await ownerAction(app, item.id, "a", "done", "本人自己做完了", "owner");
    expect(await cards()).toHaveLength(0);
    await reportStage(app, item.id, "b", { state: "blocked", note: "部署失败（ask0mabcdefgh1234567）", waitingOn: "等本人给环境" }, agent);
    const first = await getAsk(app, (await s("b")).askId!);
    expect(first.question).toContain("**「b」卡住了**");
    expect(first.question).toContain("**现在**\n部署失败");
    expect(first.question).toContain("**卡点**\n等本人给环境");
    expect(first.question).not.toContain("ask0");
    expect(await cards()).toHaveLength(0);
    await reportStage(app, item.id, "b", { state: "skip", note: "这次不用" }, agent);
    expect((await getAsk(app, first.id)).status).toBe("cancelled");
  });
  it("流程的提问卡片自己说得清：哪件事哪一段、要定什么、结果和之后接着什么，不带内部编号", async () => {
    const { app, item, s } = await setup([stage("a", { done: "confirm", note: "核对需求点。拿不准的问本人" }), stage("b", { gate: "confirm", note: "在测试环境逐条验收。截图留证" })]);
    app.config.webUrl = "https://omem.example.test/";
    const carrier = (await s("a")).by!;
    const r = (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "依据" })).id;
    await reportStage(app, item.id, "a", { state: "done", note: "需求点核对完了，改名入口另排（ask0mabcdefgh1234567）", evidence: [r] }, { actor: "assistant", runId: (await s("a")).by!, userId: "owner" });
    const done = (await getAsk(app, (await s("a")).askId!)).question;
    expect(done.split("\n\n")[0]).toBe("**「a」等你确认做完**"); expect(done).toContain("事项：示例商城退款");
    expect(done.split("\n\n")[1]).toContain(`[事项流程页](https://omem.example.test/#/items/${item.id}/flow?stage=a)`);
    expect(done).toContain(`[承担者运行](https://omem.example.test/#/runs/${carrier})`);
    expect(done).toContain("**结果**\n需求点核对完了，改名入口另排");
    expect(done).not.toContain("ask0");
    expect(done).toContain("确认后接着：b");
    expect(done).toContain(`[看运行](https://omem.example.test/#/runs/${r})`);
    await ownerAction(app, item.id, "a", "confirm", undefined, "owner");
    const gate = (await getAsk(app, (await s("b")).askId!)).question;
    expect(gate.split("\n\n")[0]).toBe("**「b」等你确认开始**");
    expect(gate).toContain("**这一段做什么**\n助手来做。\n在测试环境逐条验收。截图留证");
    expect(gate).toContain("**前面**\na（已完成）：需求点核对完了，改名入口另排");
    expect(gate).not.toContain("要你定的事"); expect(gate).not.toContain("交了结果就算做完");
  });
  it("开始卡片里的“前面”只取上一段的第一句，不把它自己的小标题和半截正文带进来；进展卡逐段列出状态", async () => {
    const { app, item, s } = await setup([stage("a"), stage("b", { gate: "confirm", note: "补登缺的事件" })]);
    const note = "前端合并版已核对，平台还缺 34 个场景。\n\n**现在**\n三个端的 18 个新事件已保存，入口的场景还没建。\n\n**依据**\n核对记录";
    const r = (await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "依据" })).id;
    await reportStage(app, item.id, "a", { state: "done", note, evidence: [r] }, { actor: "assistant", runId: (await s("a")).by!, userId: "owner" });
    const gate = (await getAsk(app, (await s("b")).askId!)).question;
    expect(gate).toContain("**前面**\na（已完成）：前端合并版已核对，平台还缺 34 个场景。\n\n**这一段做什么**");
    expect(gate).not.toContain("现在"); expect(gate).not.toContain("…");
    await progress(app, item.id, [], true);
    const body = (await all<{ body: string }>(app.db, "select body from notifications where json_extract(context,'$.entityId')=? and json_extract(context,'$.view')='flow'", item.id)).at(-1)?.body ?? "";
    expect(body).toContain("**流程**\n1. a：已完成\n2. **b：等你开始**");
  });
  it("运行交了截图再报做完：卡片带上截图、保留分段的结论，事项页这一段列出截图", async () => {
    const { app, item, s } = await setup([stage("a"), stage("b")]);
    const runId = (await s("a")).by!;
    const inbox = artifactInbox(app, runId);
    writeFileSync(join(inbox, "repro-01-下载后仍是全量.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    await collectInbox(app, runId, { source: "agent", by: "assistant" });
    const note = "已复现：只留 1 列，导出仍是 7 列。\n\n步骤：测试环境 → 数据明细 → 自定义列只留访问人数 → 下载。\n\n原因：导出接口只收日期区间，没有列参数。";
    await reportStage(app, item.id, "a", { state: "blocked", note: "要本人给测试账号", waitingOn: "本人" }, { actor: "assistant", runId, userId: "owner" });
    const first = (await s("a")).askId!;
    expect((await getAsk(app, first)).status).toBe("pending");
    await reportStage(app, item.id, "a", { state: "done", note, evidence: [`run:${runId}`] }, { actor: "assistant", runId, userId: "owner" });
    expect((await getAsk(app, first)).status).toBe("cancelled");
    expect(await one<{ summary: string; detail: string }>(app.db, "select summary, detail from item_changes where item_id = ? and origin = 'flow' and summary like '%做完'", item.id)).toMatchObject({ summary: "「a」做完", detail: expect.stringContaining("已复现") });
    const n = (await one<{ body: string; context: string }>(app.db, "select body, context from notifications where id = ?", (await itemFlow(app, item.id))!.card!))!;
    expect(n.body).toContain("已复现：只留 1 列，导出仍是 7 列。\n\n步骤：");
    const images = JSON.parse(n.context).images as string[];
    expect(images).toHaveLength(1);
    const { itemNotificationCard } = await import("../../../src/adapters/channels/lark/cards/notification-cards.ts");
    const card = JSON.stringify(await itemNotificationCard(app, { ...JSON.parse(n.context), id: "n", at: "", title: item.title, body: n.body, link: null, readAt: null, userId: "owner" }, [{ key: "img_test", alt: "下载后仍是全量" }]));
    expect(card).toContain("img_test");
    const view = await flowView(app, item.id);
    expect(view.stages.find((x) => x.id === "a")!.shots.map((a) => a.id)).toEqual(images);
    expect(view.stages.find((x) => x.id === "b")!.shots).toEqual([]);
    // The same picture handed in again under another name shows once.
    writeFileSync(join(artifactInbox(app, runId), "repro-01-copy.png"), Buffer.from("89504e470d0a1a0a", "hex"));
    await collectInbox(app, runId, { source: "agent", by: "assistant" });
    expect((await flowView(app, item.id)).stages.find((x) => x.id === "a")!.shots.map((a) => a.id)).toEqual(images);
  });
  it("together: push：同一次推送的几件事项合用一个回归验证运行，结果按事项分开", async () => {
    const app = await appFor();
    const pushed = (head: string) => [{ space: "personal", branch: "feat/refund", head }];
    const make = async (title: string, head: string) => {
      const item = await upsertItem(app, undefined, { title, spaceId: "personal" }, "user");
      const r = await createRun(app, { kind: "code", spaceId: "personal", title: `修 ${title}`, input: { itemId: item.id, repos: ["personal"] }, userId: "owner" });
      await setRunOutput(app, r.id, { pushed: pushed(head) });
      await addLocalMaterials(app, item.id, [{ kind: "run", ref: r.id }], "owner");
      return item;
    };
    const a = await make("退款金额不对", "a".repeat(40)), b = await make("退款单号截断", "a".repeat(40)), c = await make("别的分支", "c".repeat(40));
    await saveFlow(app, yaml([stage("verify", { together: "push" }), stage("accept", { by: "wait" })]), "user");
    for (const x of [a, b, c]) await startFlow(app, x.id, "demo", owner);
    const runOf = async (id: string) => (await getStage(app, id, "verify")).control.runId!;
    expect(await runOf(a.id)).toBe(await runOf(b.id));
    expect(await runOf(c.id)).not.toBe(await runOf(a.id));
    const shared = await getRun(app, await runOf(a.id));
    expect(shared.title).toBe("2 件事项 · verify");
    expect((shared.input.items as { itemId: string }[]).map((x) => x.itemId)).toEqual([a.id, b.id]);
    expect((await one<{ n: string | null }>(app.db, "select not_before n from runs where id=?", shared.id))?.n).toBeTruthy();
    // Stopping one item's flow lets that item go; the run stays for the other.
    const d = await make("不修了", "a".repeat(40));
    await startFlow(app, d.id, "demo", owner);
    expect(await runOf(d.id)).toBe(shared.id);
    await stopFlow(app, d.id, "owner");
    expect((await getRun(app, shared.id)).status).toBe("queued");
    expect(((await getRun(app, shared.id)).input.items as { itemId: string }[]).map((x) => x.itemId)).toEqual([a.id, b.id]);
    // Hand-finishing a shared stage detaches that item. Stopping its flow later must leave the other item running.
    const e = await make("退款时间显示错误", "c".repeat(40));
    await startFlow(app, e.id, "demo", owner);
    const other = await runOf(e.id);
    expect(other).toBe(await runOf(c.id));
    await ownerAction(app, c.id, "verify", "done", "已单独验证", "owner");
    expect((await getRun(app, other)).input.items).toMatchObject([{ itemId: e.id }]);
    await stopFlow(app, c.id, "owner");
    expect((await getRun(app, other)).status).toBe("queued");
    await stopFlow(app, e.id, "owner");
    expect((await getRun(app, other)).status).toBe("cancelled");
    expect(() => parseFlow(yaml([stage("x", { by: "owner", together: "push" })]))).toThrow("together");

    const ctx: ToolContext = { app, runId: shared.id, spaceId: "personal", spaces: ["personal"], writable: ["personal"], tools: null, actor: "agent", userId: "owner" };
    const test = (name: string, status = "passed") => [{ name, status, mode: "浏览器" }];
    expect((await callTool(ctx, "report_tests", { tests: test("金额") })).text).toContain("带 item");
    expect((await callTool(ctx, "report_tests", { tests: test("金额"), item: c.id })).isError).toBe(true);
    expect((await callTool(ctx, "report_tests", { tests: test("金额"), item: a.id })).isError).toBe(false);
    expect((await callTool(ctx, "report_tests", { tests: test("单号", "failed"), item: b.id })).isError).toBe(false);
    const tests = async (id: string) => (await flowView(app, id)).stages[0].tests.map((t) => `${t.name}:${t.status}`);
    expect(await tests(a.id)).toEqual(["金额:passed"]);
    expect(await tests(b.id)).toEqual(["单号:failed"]);

    await reportStage(app, a.id, "verify", { state: "done", note: "金额对了", evidence: [`run:${shared.id}`] }, { actor: "assistant", runId: shared.id, userId: "owner" });
    expect((await getStage(app, a.id, "verify")).state).toBe("done");
    expect((await getStage(app, b.id, "verify")).state).toBe("doing");
    await reportStage(app, b.id, "verify", { state: "blocked", note: "单号仍截断", waitingOn: "重新修复" }, { actor: "assistant", runId: shared.id, userId: "owner" });
    expect((await getStage(app, b.id, "verify")).state).toBe("blocked");
  });
  it("阶段自己的运行已经问了本人，再报卡住等本人时不另发进度卡", async () => {
    const { app, item, s } = await setup([stage("a")]);
    const runId = (await s("a")).by!;
    await createAsk(app, { runId, userId: "owner", question: "核对稿填好了，改完确认", options: [{ label: "确认" }], allowText: true });
    await reportStage(app, item.id, "a", { state: "blocked", note: "等本人确认核对稿", waitingOn: "本人" }, { actor: "assistant", runId, userId: "owner" });
    expect((await s("a")).state).toBe("blocked");
    expect(await all(app.db, "select id from notifications where json_extract(context, '$.entityId') = ?", item.id)).toHaveLength(0);
  });
  it("卡住等本人确认一份表格时带上链接：事项页这一段、进度视图和给本人的卡片都能直接点开", async () => {
    const { app, item, s } = await setup([stage("a"), stage("b")]);
    const runId = (await s("a")).by!;
    const agent = { actor: "assistant", runId, userId: "owner" } as const;
    await expect(reportStage(app, item.id, "a", { state: "blocked", note: "核对稿填好了", waitingOn: "本人", links: [{ label: "核对表", url: "javascript:alert(1)" }] }, agent)).rejects.toThrow("http");
    const links = [{ label: "埋点核对表", url: "https://tenant.larkoffice.com/sheets/example" }];
    await reportStage(app, item.id, "a", { state: "blocked", note: "核对稿填好了，等本人改完确认", waitingOn: "本人", links }, agent);
    expect((await flowView(app, item.id)).stages.find((x) => x.id === "a")!.links).toEqual(links);
    const card = await getAsk(app, (await getStage(app, item.id, "a")).askId!);
    expect(card.question).toContain("[埋点核对表](https://tenant.larkoffice.com/sheets/example)");
    const { itemProgress } = await import("../../../src/loops/chat/progress.ts");
    const task = (await itemProgress(app, item.id, { user: "owner" })).find((v) => v.kind === "flow")!.tasks.find((t) => t.id === "a")!;
    expect(task.outputs?.[0]).toEqual({ kind: "link", ref: links[0].url, label: "埋点核对表" });
    // A later report without links keeps them; an empty list clears them.
    await reportStage(app, item.id, "a", { state: "blocked", note: "还在等本人", waitingOn: "本人" }, agent);
    expect((await flowView(app, item.id)).stages.find((x) => x.id === "a")!.links).toEqual(links);
    await reportStage(app, item.id, "a", { state: "blocked", note: "表格作废了", waitingOn: "本人", links: [] }, agent);
    expect((await flowView(app, item.id)).stages.find((x) => x.id === "a")!.links).toEqual([]);
  });
  it("本人承担的阶段，助手说做完了只会变成问本人的确认；本人确认才完成", async () => {
    const { app, item, s } = await setup([{ id: "push", name: "推送", by: "owner" }, stage("deploy")]);
    expect(await s("push")).toMatchObject({ state: "doing", by: "owner" });
    await reportStage(app, item.id, "push", { state: "done", note: "本人在对话里说推送了" }, { actor: "assistant", userId: "owner" });
    // Not done, and the stage after it has not started.
    expect(await s("push")).toMatchObject({ state: "doing", waitingOn: "owner" });
    expect((await s("deploy")).state).toBe("pending");
    const ask = await getAsk(app, (await s("push")).askId!);
    expect(ask.question).toContain("助手说已经做完了");
    await expect(answerAsk(app, ask.id, { choice: 0, by: "another" })).rejects.toThrow();
    expect((await s("push")).state).toBe("doing");
    await answerAsk(app, ask.id, { choice: 0, by: "owner" });
    expect((await s("push")).state).toBe("done");
    expect((await s("deploy")).state).toBe("doing");
  });
  it("要本人确认或由本人承担的阶段，助手不能跳过；本人可以，自动的阶段助手可以", async () => {
    const { app, item, s } = await setup([stage("clarify", { done: "confirm" }), stage("auto"), { id: "release", name: "上线", gate: "confirm", by: { run: {} } }, { id: "check", name: "核对", by: "owner" }]);
    const agent = { actor: "assistant", userId: "owner" };
    for (const id of ["clarify", "release", "check"]) await expect(reportStage(app, item.id, id, { state: "skip", note: "看起来不需要" }, agent)).rejects.toThrow("不能由你跳过");
    expect((await s("clarify")).state).toBe("doing");
    await ownerAction(app, item.id, "clarify", "skip", "这次需求很清楚", "owner");
    expect((await s("clarify")).state).toBe("skipped");
    expect((await s("auto")).state).toBe("doing");
    await reportStage(app, item.id, "auto", { state: "skip", note: "这次没有可做的" }, agent);
    expect((await s("auto")).state).toBe("skipped");
  });
});

describe("跳过阶段仍等上游", () => {
  const chain = [stage("push", { name: "推送", by: "wait" }), stage("verify", { by: "wait" }), stage("accept", { by: "wait" }), stage("release", { name: "上线", by: "owner" })];
  async function skippedChain() {
    const result = await setup(chain);
    for (const middle of ["verify", "accept"]) await ownerAction(result.app, result.item.id, middle, "skip", "这次不做", "owner");
    return result;
  }
  it("跳过两段以后，下游仍等未完成的推送；手动跳过仍可用", async () => {
    const { app, item, s } = await skippedChain();
    expect(await s("release")).toMatchObject({ state: "pending", attempt: 0 });
    await done(app, item.id, "push");
    expect(await s("release")).toMatchObject({ state: "doing", waitingOn: "owner", askId: null });
    await ownerAction(app, item.id, "release", "skip", "这次不发布", "owner");
    expect((await s("release")).state).toBe("skipped");
  });
  it.each(["未动", "本人写过说明", "承担者写过说明", "承担运行只排队", "承担运行已开始"])("旧流程提前上线：%s", async (activity) => {
    const { app, item, s } = await skippedChain();
    const enteredAt = new Date().toISOString();
    const carrier = activity.startsWith("承担运行") ? (await createRun(app, { userId: "owner", kind: "agent", title: "检查上线", spaceId: "personal" })).id : undefined;
    if (activity === "承担运行已开始") await run(app.db, "update runs set status='running',started_at=? where id=?", enteredAt, carrier!);
    await changeStage(app, item.id, "release", "doing", { by: "owner", enteredAt, waitingOn: "owner", attempt: 1, control: { runId: carrier } }, { actor: "host" }, "等你上线");
    const ask = await oldOwnerAsk(app, item.id, "release");
    if (activity.endsWith("写过说明")) await changeStage(app, item.id, "release", "doing", {}, { actor: activity.startsWith("本人") ? "owner" : "agent" }, "已开始准备");
    await advance(app, item.id);
    if (activity !== "未动" && activity !== "承担运行只排队") {
      expect((await s("release")).state).toBe("doing");
      expect((await getAsk(app, ask.id)).status).toBe("pending");
      return;
    }
    expect(await s("release")).toMatchObject({ state: "pending", enteredAt: null, askId: null });
    expect((await getAsk(app, ask.id)).status).toBe("cancelled");
    if (carrier) expect((await getRun(app, carrier)).status).toBe("cancelled");
    expect((await one<{ body: string }>(app.db, "select body from notifications where json_extract(context,'$.entityId')=? order by rowid desc limit 1", item.id))?.body).toContain("『上线』开早了：上游『推送』还没完成，已收回");
    await done(app, item.id, "push");
    expect(await s("release")).toMatchObject({ state: "doing", attempt: 2, askId: null });
  });
});
