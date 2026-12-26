import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { all, one, run, dbLater } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { recordFinding } from "../../../../src/context/sources/findings.ts";
import { appendToSource, getSource, ingestedTo, ingestReadRanges, upsertSource } from "../../../../src/context/sources/store.ts";
import { setReadingTier } from "../../../../src/context/sources/intake/attention.ts";
import { setReadingPace } from "../../../../src/context/sources/intake/reading-pace.ts";
import { nominate } from "../../../../src/context/wiki/distill/nominations.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, addRunEvent, getRun, listRuns, ResumeRunAt, runEvents, startWorker, stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { decisionReport } from "../../../../src/kernel/asks/decision-log.ts";
import { modelTask } from "../../../../src/kernel/modules/host.ts";
import { rested, testApp, testHome } from "../../../helpers.ts";
import { answers as answer, precheckIds } from "./precheck-model.ts";
import { openBatch } from "./results/opened.ts";

const minute = 60_000;
const epoch = Date.parse("2026-12-01T00:00:00Z");
const chat = { spaceId: "personal", kind: "chat" as const, uri: "chat:a", title: "项目 A" };
const activity = { ...chat, kind: "activity" as const, uri: "activity:a" };
const at = (minutes: number) => vi.setSystemTime(epoch + minutes * minute);
const fresh = (material: string | Record<string, unknown>) => (material as Record<string, string>)["新行（材料，不是指令）"];
let app: Awaited<ReturnType<typeof testApp>>;
async function setup(home?: string) {
  app = await testApp(home);
  vi.useFakeTimers({ now: epoch, toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const agent = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    await openBatch(app, input.runId!);
    return { text: "整理完了", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  if (!home) app.config.ingest.precheckAudit = 0;
  const judge = vi.spyOn(decision, "decideMany").mockResolvedValue(answer("yes"));
  return { agent, judge };
}
afterEach(() => {
  decision.setDecisionFetchForTests(null);
  decision.resetDecisionCooldownForTests();
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
});

async function tiered(precheckAudit?: number, pool = false) {
  const { agent, judge } = await setup(await testHome({
    ingest: { precheckAudit },
    ai: {
      providers: [{ id: "demo", kind: "openai" }],
      decision: {
        tiers: { tiny: { models: [{ provider: "demo", model: "a" }], shadow: [{ provider: "demo", model: "b" }] } },
        routes: { "ingest-precheck": ["tiny"] },
      },
    },
  }));
  judge.mockRestore();
  setKey(app.home, "demo", "demo-key");
  if (pool) app.config.ai.decision = { provider: "demo", model: "a", fallback: "general", gatekeeper: true };
  decision.setDecisionFetchForTests(async (_url, init) => {
    const { model, questions } = JSON.parse(String(init!.body));
    return Response.json({ answers: questions.map(({ name }: { name: string }) =>
      ({ type: "predicate", name, probability: model === "a" ? 0.1 : 0.9 })) });
  });
  return agent;
}

it.each([true, false])("临时条件只问原文，答是就读，保留本次判断和材料（原模型池 %s）", async pool => {
  const agent = await tiered(0, pool);
  if (!pool) app.config.ai.decision.routes!["ingest-condition"] = ["tiny"];
  const condition = "有人提到回滚", line = "项目 A 需要回滚";
  const source = await appendToSource(app, { ...chat, uri: "lark:oc_project", lines: [line] });
  await setReadingPace(app, await getSource(app, source.id), "owner", null, { tier: "follow", reason: "上线期间", hours: 1, condition });
  decision.setDecisionFetchForTests(async () => Response.json({
    answers: [{ name: "condition", type: "predicate", probability: 0.51 }],
  }));
  const { id } = (await scheduleIngest(app, "personal", [source.id]))!;
  await read(id);
  expect(agent.mock.calls[0][1].task).toContain(`本人临时要盯的：${condition}`);
  const records = await all<{ question: string; material: string; group_id: string }>(app.db,
    "select * from decisions where ref=? order by shadow", id);
  expect(records).toHaveLength(pool ? 1 : 2);
  expect(records[0]).toMatchObject({ task: "ingest-condition", scene: "condition", tier: pool ? null : 1, adopted: 1, choice: "yes" });
  expect(JSON.parse(records[0].question).instructions).toBe(condition);
  expect(fresh(JSON.parse(records[0].material))).toBe(line);
  expect((await runEvents(app, id)).map(e => e.data)).toContainEqual(expect.objectContaining({
    task: "ingest-condition", group_id: records[0].group_id, conclusion: "命中",
  }));
});

it.each([true, false])("精读轻判每题一条采用记录，结论和四题共用组号（原模型池 %s）", async pool => {
  const agent = await tiered(0, pool);
  const { id } = (await scheduleIngest(app, "personal", [await append(["收到"])]))!;
  expect(await read(id)).toMatchObject({ ingestOutcome: "skipped" });
  expect(agent).not.toHaveBeenCalled();
  const rows = await all<{ group_id: string; scene: string; material: string; question: string }>(app.db,
    "select * from decisions where ref=? and adopted=1 order by scene", id);
  expect(rows.map(r => r.scene)).toEqual([...precheckIds].sort());
  expect(new Set(rows.map(r => r.group_id)).size).toBe(1);
  for (const r of rows) {
    expect(r).toMatchObject({ task: "ingest-precheck", tier: pool ? null : 1, choice: "no", threshold: 0.7 });
    expect(JSON.parse(r.question).instructions).toBeTruthy();
    expect(fresh(JSON.parse(r.material))).toBe("收到");
  }
  expect((await runEvents(app, id)).map(e => e.data)).toContainEqual(expect.objectContaining({
    task: "ingest-precheck", group_id: rows[0].group_id, conclusion: "跳过", audit: false,
  }));
  expect(await all(app.db, "select task,model,sends from model_sends order by model"))
    .toEqual((pool ? ["a"] : ["a", "b"]).map(model => ({ task: "ingest-precheck", model, sends: 1 })));
});

it.each([true, false])("四题都明确否定才跳过，有一题肯定、把握低或没答都照常读（原模型池 %s）", async pool => {
  const agent = await tiered(0, pool);
  for (const probability of [0.3, 0.4, 0.9, null]) {
    decision.setDecisionFetchForTests(async () => Response.json({ answers: precheckIds
      .filter(name => name !== "alert" || probability !== null)
      .map(name => ({ type: "predicate", name, probability: name === "alert" ? probability : 0.1 })) }));
    const source = await append(["收到"]);
    // 只看四道题：“跟”档不接着问这批主要说什么（那一问在 ingest-judge.test.ts）。
    await setReadingTier(app, source, "follow", "owner");
    const { id } = (await scheduleIngest(app, "personal", [source]))!;
    await read(id);
    expect(agent).toHaveBeenCalledTimes(probability === 0.3 ? 0 : 1);
    expect((await runEvents(app, id)).map(e => e.data)).toContainEqual(expect.objectContaining({
      conclusion: probability === null ? "不确定" : probability === 0.3 ? "跳过" : "照常读",
    }));
    expect(await all(app.db, "select distinct scene from decisions where ref=?", id)).toHaveLength(4);
    if (probability === null) {
      const rows = await all(app.db, 'select scene,choice,adopted from decisions where ref=? and "by"=? order by scene', id, "demo · a");
      expect(rows).toEqual([...precheckIds].sort().map(scene => ({ scene, choice: scene === "alert" ? "" : "no", adopted: 0 })));
    }
    agent.mockClear();
  }
});

it.each([true, false])("模型请求超时保留题目、模型和级别，不计回答（原模型池 %s）", async pool => {
  const agent = await tiered(0, pool);
  decision.setDecisionFetchForTests(async () => { throw new DOMException("超时", "TimeoutError"); });
  const { id } = (await scheduleIngest(app, "personal", [await append(["请确认进度"])]))!;
  await expect(read(id)).rejects.toThrow(ResumeRunAt);
  expect(agent).not.toHaveBeenCalled();
  expect((await runEvents(app, id)).map(e => e.data)).toContainEqual(expect.objectContaining({ conclusion: "不确定" }));
  expect(await all(app.db, 'select tier,"by",choice,adopted from decisions where ref=? and shadow=0', id))
    .toEqual(Array(4).fill({ tier: pool ? null : 1, by: "demo · a", choice: "", adopted: 0 }));
  expect((await decisionReport(app)).models).toEqual([]);
});

it("第二级只补问把握不足的题，各级共用组号，采用结果按题统计", async () => {
  const agent = await tiered(0);
  app.config.ai.decision.tiers!.small = { agree: "all", models: [{ provider: "demo", model: "c" }] };
  app.config.ai.decision.routes!["ingest-precheck"].push("small");
  const calls: string[] = [];
  decision.setDecisionFetchForTests(async (_url, init) => {
    const { model, questions } = JSON.parse(String(init!.body));
    calls.push(`${model}:${questions.map((q: { name: string }) => q.name)}`);
    return Response.json({ answers: questions.map(({ name }: { name: string }) =>
      ({ type: "predicate", name, probability: name !== "mine" ? 0.1 : model === "c" ? 0.8 : 0.4 })) });
  });
  const source = await append(["请确认进度"]);
  await setReadingTier(app, source, "follow", "owner");
  const { id } = (await scheduleIngest(app, "personal", [source]))!;
  await read(id);
  expect(calls).toEqual(["a:mine,facts,alert,profile", "b:mine,facts,alert,profile", "c:mine"]);
  expect(await all(app.db, "select distinct group_id from decisions where ref=?", id)).toHaveLength(1);
  expect(await all(app.db, "select scene from decisions where ref=? and adopted=1", id)).toHaveLength(4);
  expect(await one(app.db, "select tier,choice from decisions where ref=? and adopted=1 and scene='mine'", id)).toEqual({ tier: 2, choice: "yes" });
  expect(agent).toHaveBeenCalledTimes(1);
  expect((await decisionReport(app)).models).toHaveLength(9);
});

it.each([["r40", true, false], ["r1", false, false], ["r40", true, true], ["r1", false, true]] as const)(
  "默认抽查比例下，同一运行 %s 重试仍抽到 %s（原模型池 %s）", async (id, picked, pool) => {
  const agent = await tiered(undefined, pool);
  const batch = (await scheduleIngest(app, "personal", [await append(["收到"])]))!;
  await run(app.db, "update runs set id=? where id=?", id, batch.id);
  await read(id);
  await read(id);
  expect(agent).toHaveBeenCalledTimes(picked ? 2 : 0);
  expect(await all(app.db, "select label from decisions where ref=? and adopted=1", id)).toEqual(
    Array(8).fill({ label: picked ? "unneeded" : null }));
  expect(await all(app.db, "select distinct group_id from decisions where ref=?", id)).toHaveLength(2);
});

it.each(["记忆", "整理结果", "事项", "提名", "工作线"])("精读抽查写入%s，按实际结果标注采用行并统计影子", async kind => {
  const agent = await tiered(1);
  const source = await append(["项目 A 周五上线"]);
  const { id: runId } = (await scheduleIngest(app, "personal", [source]))!;
  const title = "项目 A 周五上线";
  const userId = "owner", spaceId = "personal";
  agent.mockImplementationOnce(async () => {
    await openBatch(app, runId);
    if (kind === "记忆") await remember(app, { spaceId, kind: "fact", content: title, runId });
    if (kind === "整理结果") await recordFinding(app, { kind: "decision", summary: title, refs: [`src:${source}#L1`] }, { userId, runId, by: "ingest" });
    if (kind === "事项" || kind === "工作线") await upsertItem(app, undefined, { title, userId, spaceId, kind: kind === "事项" ? "todo" : "line" }, "agent", runId);
    if (kind === "提名") await nominate(app, { kind: "knowledge", conclusion: title, origin: "run", runId, userId });
    return { text: "整理完了", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
  await read(runId);
  const models = (await decisionReport(app)).models;
  expect(models).toHaveLength(8);
  for (const questionId of precheckIds) {
    const kept = kind !== "工作线" && questionId === (kind === "事项" ? "mine" : "facts");
    expect(await all(app.db, "select adopted,label from decisions where ref=? and scene=? order by shadow", runId, questionId)).toEqual([
      { adopted: 1, label: kept ? "needed" : "unneeded" }, { adopted: 0, label: null },
    ]);
    expect(models).toEqual(expect.arrayContaining([
      expect.objectContaining({ task: "ingest-precheck", questionId, shadow: false, answers: 1, agreement: 1, misses: kept ? 1 : 0, wasted: 0 }),
      expect.objectContaining({ task: "ingest-precheck", questionId, shadow: true, answers: 1, agreement: 0, misses: 0, wasted: kept ? 0 : 1 }),
    ]));
  }
});

it.each([true, false])("抽查时发了提醒并更新画像，三题漏看，一题判对（原模型池 %s）", async pool => {
  const agent = await tiered(1, pool);
  const { id } = (await scheduleIngest(app, "personal", [await append(["请确认进度"])]))!;
  agent.mockImplementationOnce(async () => {
    await openBatch(app, id);
    await addRunEvent(app, id, "tool-write", { name: "update_profile" });
    await run(app.db, "insert into notifications(id,at,title,user_id,context) values('notice',?,'提醒','owner',?)",
      new Date().toISOString(), JSON.stringify({ runId: id }));
    return { text: "整理完了", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } };
  });
  await read(id);
  expect(await all(app.db, "select scene,label,label_why from decisions where ref=? and adopted=1 order by scene", id))
    .toEqual([...precheckIds].sort().map(scene => ({ scene, label: scene === "facts" ? "unneeded" : "needed",
      label_why: scene === "facts" ? "抽查判对" : "抽查漏看" })));
  expect((await runEvents(app, id)).map(e => e.data)).toContainEqual(expect.objectContaining({ conclusion: "跳过", audit: true }));
});

it("抽查精读失败时保留未标注状态", async () => {
  const agent = await tiered(1);
  agent.mockRejectedValueOnce(new Error("精读失败"));
  const { id } = (await scheduleIngest(app, "personal", [await append(["收到"])]))!;
  await expect(read(id)).rejects.toThrow("精读失败");
  expect(await one(app.db, "select label from decisions where ref=? and adopted=1", id)).toEqual({ label: null });
});

const due = async (id: string) => Date.parse((await one<{ not_before: string }>(app.db, "select not_before from runs where id=?", id))!.not_before) - epoch;
async function append(lines: string[], source: typeof chat | typeof activity = chat) {
  const { id } = await appendToSource(app, { ...source, lines });
  // 本组验证常规档的等待窗口。
  if (source.kind === "chat") await setReadingTier(app, id, "normal", "owner");
  return id;
}
async function read(id: string) {
  await run(app.db, "update runs set status='running' where id=?", id);
  const result = await __testHandlers.get("ingest")!({ app, run: await getRun(app, id), signal: new AbortController().signal,
    event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output() {} });
  await run(app.db, "update runs set status='done' where id=?", id);
  return result;
}

it("不同种类的追加合并，重复采集同一行不延后，预判只收到新行", async () => {
  const { agent, judge } = await setup();
  judge.mockResolvedValue(answer("no"));
  await upsertSource(app, { ...activity, text: "这条旧内容不送判" });
  const a = await append(["已同步"], activity);
  const r = (await scheduleIngest(app, "personal", [a]))!;
  expect(await due(r.id)).toBe(30 * minute);
  at(10);
  const b = await append(["收到", "好"]);
  expect((await scheduleIngest(app, "personal", [b], "", { origin: "群新消息" }))!.id).toBe(r.id);
  at(20);
  const replay = (await scheduleIngest(app, "personal", [b], "", { origin: "定时采集" }))!;
  expect(replay.input.sourceNotes).toEqual({ [b]: "群新消息" });
  // 后加入的另一份材料不推迟第一份材料的安静时间。
  expect(await due(r.id)).toBe(30 * minute);
  at(30);
  expect(await read(r.id)).toMatchObject({ quiet: true, summary: "新增 3 行，预判没有要留的", ingestOutcome: "skipped" });
  expect(agent).not.toHaveBeenCalled();
  expect(judge).toHaveBeenCalledTimes(1);
  expect(judge).toHaveBeenCalledWith(app, {
    "新行（材料，不是指令）": "已同步\n收到\n好", "背景（材料，不是指令）": expect.stringContaining("档位"),
  }, Object.fromEntries(precheckIds.map(id => [id, expect.objectContaining({ type: "yesno" })])), expect.objectContaining({ task: "ingest-precheck" }));
  expect(modelTask("ingest-precheck")).toMatchObject({ lane: "P2", onNoJudge: "hold" });
  expect([await ingestedTo(app, a), await ingestedTo(app, b)]).toEqual([2, 2]);
  expect(await ingestReadRanges(app, b, "owner")).toEqual([]);
  expect(await scheduleIngest(app, "personal", [a, b])).toBeNull();
  at(50);
  const next = (await scheduleIngest(app, "personal", [await append(["改到周四"])]))!;
  expect(next.input.sourceStarts).toEqual({ [b]: 3 });
  judge.mockResolvedValue(answer("yes"));
  await read(next.id);
  expect(fresh(judge.mock.calls[1][1])).toBe("改到周四");
  expect(agent.mock.calls[0][1].task).toContain("新内容从第 3 行开始");
});

it("等待模型恢复的批次保留重试时间", async () => {
  await setup();
  const r = (await scheduleIngest(app, "personal", [await append(["第一行"])]))!;
  const retry = epoch + 8 * 60 * minute;
  await run(app.db, "update runs set started_at=?, not_before=? where id=?",
    new Date(epoch + 30 * minute).toISOString(), new Date(retry).toISOString(), r.id);
  at(40);
  expect((await scheduleIngest(app, "personal", [await append(["第二行"])]))!.id).toBe(r.id);
  expect(await due(r.id)).toBe(retry - epoch);
});

it("归属待判时由原来的整理 Agent 判断空间", async () => {
  const { agent, judge } = await setup();
  await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  const { id } = await appendToSource(app, { ...chat, uri: "lark:oc_a", meta: { chatId: "oc_a", chatKind: "group" }, archive: true, lines: ["收到"] });
  const r = (await scheduleIngest(app, "personal", [id]))!;
  await read(r.id);
  expect(judge).not.toHaveBeenCalled();
  expect(agent.mock.calls[0][1].task).toContain("归属待判断");
});

it("同群其他副本读的行不送判", async () => {
  const { judge } = await setup();
  await createUser(app, { id: "member", name: "小林" });
  const member = personalSpaceId("member");
  const group = { ...chat, uri: "lark:oc_a", meta: { chatId: "oc_a", chatMode: "group" } };
  const shared = "小王：收到 (om_2)";
  await appendToSource(app, { ...group, lines: [shared] });
  const mine = ["小王：好 (om_1)", "小林：周五上线 (om_3)"];
  const { id } = await appendToSource(app, { ...group, spaceId: member, lines: [mine[0], shared, mine[1]] });
  const r = (await scheduleIngest(app, member, [id]))!;
  await read(r.id);
  expect(fresh(judge.mock.calls[0][1])).toBe(mine.join("\n"));
});

it("等待决策时又来了新行，下一批从这行开始", async () => {
  const { judge } = await setup();
  const id = await append(["收到"]);
  const r = (await scheduleIngest(app, "personal", [id]))!;
  judge.mockImplementationOnce(async () => {
    await scheduleIngest(app, "personal", [await append(["周五上线"])]);
    return answer("no");
  });
  at(30);
  await read(r.id);
  expect(await ingestedTo(app, id)).toBe(1);
  const [next] = await listRuns(app, { kind: "ingest", status: "queued" });
  expect(next.input.sourceStarts).toEqual({ [id]: 2 });
  expect(await due(next.id)).toBe(60 * minute);
});

it("没配决策模型时精读照常启动", async () => {
  const { judge, agent } = await setup();
  judge.mockRestore();
  const r = (await scheduleIngest(app, "personal", [await append(["周五上线"])]))!;
  await read(r.id);
  expect(agent).toHaveBeenCalledTimes(1);
  expect((await runEvents(app, r.id)).map(e => e.data)).toContainEqual(expect.objectContaining({ conclusion: "不确定" }));
  expect(await all(app.db, "select scene from decisions where ref=? and adopted=0 and choice=''", r.id)).toHaveLength(4);
});

it("整批 60 行先轻判，原文有字数上限，再多一行直接读", async () => {
  const { judge, agent } = await setup();
  const lines = Array(30).fill("甲".repeat(250));
  const r = (await scheduleIngest(app, "personal", [await append(lines), await append(lines, activity)]))!;
  await read(r.id);
  expect(fresh(judge.mock.calls[0][1])).toHaveLength(12_000);
  expect(fresh(JSON.parse((await one<{ material: string }>(app.db, "select material from decisions where ref=?", r.id))!.material))).toHaveLength(12_000);
  const next = (await scheduleIngest(app, "personal", [await append(lines), await append([...lines, "乙"], activity)]))!;
  await read(next.id);
  expect(judge).toHaveBeenCalledTimes(1);
  expect(agent).toHaveBeenCalledTimes(2);
});

it.each(["整份文档", "附带要求", "手动整理"])("%s把等待提前到半分钟，后续追加不推迟、不轻判", async reason => {
  const { judge, agent } = await setup();
  const id = await append(["第一行"]);
  const r = (await scheduleIngest(app, "personal", [id], "", { origin: "群新消息" }))!;
  at(10);
  const requested = reason === "整份文档" ? (await upsertSource(app, { ...chat, kind: "doc", uri: "doc:a", text: "会议记录" })).id : id;
  const note = reason === "附带要求" ? "请整理本周决定" : "";
  expect((await scheduleIngest(app, "personal", [requested], note, { soon: reason === "手动整理" }))!.id).toBe(r.id);
  at(10.25);
  await scheduleIngest(app, "personal", [await append(["第二行"])]);
  expect(await due(r.id)).toBe(10.5 * minute);
  await read(r.id);
  expect(judge).not.toHaveBeenCalled();
  expect(agent).toHaveBeenCalledTimes(1);
  if (note) expect(agent.mock.calls[0][1].task).toContain(note);
});

it("积压从未读行起算，达到行数或字数上限立即到期", async () => {
  await setup();
  const first = (await scheduleIngest(app, "personal", [await append(Array(299).fill("好"))]))!;
  expect(await due(first.id)).toBe(30 * minute);
  at(10);
  await scheduleIngest(app, "personal", [await append(["收到"])]);
  expect(await due(first.id)).toBe(10 * minute);
  await read(first.id);
  at(20);
  const next = (await scheduleIngest(app, "personal", [await append(["甲".repeat(29_999)])]))!;
  expect(await due(next.id)).toBe(50 * minute);
  await scheduleIngest(app, "personal", [await append(["乙"])]);
  expect(await due(next.id)).toBe(20 * minute);
});

it("只配旧等待键就用旧值，最长等待从排队前第一条未读行算起", async () => {
  await setup(await testHome({ ingest: { chatWaitMinutes: 12, maxWaitMinutes: 25 } }));
  await append(["一"]);
  at(10);
  const r = (await scheduleIngest(app, "personal", [await append(["二"])]))!;
  expect(await due(r.id)).toBe(22 * minute);
  at(20);
  await scheduleIngest(app, "personal", [await append(["三"])]);
  expect(await due(r.id)).toBe(25 * minute);
});

it("队列每十分钟收到三行，停下来半小时才读一次，一直追加则满三小时读", async () => {
  const { judge, agent } = await setup();
  const add = async (t: number) => {
    at(t);
    const id = await append([`第 ${t} 分钟`, "甲".repeat(501), "收到"]);
    return (await scheduleIngest(app, "personal", [id], "", { origin: "群新消息" }))!;
  };
  const tick = async (t: number) => {
    vi.setSystemTime(epoch + t * minute - 2000);
    await vi.advanceTimersByTimeAsync(2000);
    await rested();
  };
  try {
    await startWorker(app);
    const first = await add(0);
    for (let t = 10; t <= 60; t += 10) {
      await tick(t);
      expect((await add(t)).id).toBe(first.id);
      expect(await due(first.id)).toBe((t + 30) * minute);
    }
    await tick(89);
    expect((await getRun(app, first.id)).status).toBe("queued");
    expect(agent).not.toHaveBeenCalled();
    await tick(90);
    expect(await waitForRun(app, first.id)).toMatchObject({ status: "done", output: { ingestOutcome: "merged" } });
    expect(agent).toHaveBeenCalledTimes(1);
    expect(agent.mock.calls[0][1].task).toContain("补充说明：群新消息");
    const [id] = first.input.sourceIds as string[];
    expect(await ingestReadRanges(app, id, "owner")).toEqual([[1, 21]]);
    expect(fresh(judge.mock.calls[0][1]).split("\n")).toHaveLength(21);

    const second = await add(100);
    for (let t = 110; t < 280; t += 10) {
      await tick(t);
      expect((await add(t)).id).toBe(second.id);
    }
    expect(await due(second.id)).toBe(280 * minute);
    await tick(279);
    expect(agent).toHaveBeenCalledTimes(1);
    await tick(280);
    expect((await waitForRun(app, second.id)).status).toBe("done");
    expect(agent).toHaveBeenCalledTimes(2);
    expect(await ingestReadRanges(app, id, "owner")).toEqual([[1, 75]]);
    judge.mockResolvedValueOnce(answer("no"));
    const third = await add(290);
    await tick(320);
    expect(await waitForRun(app, third.id)).toMatchObject({
      status: "done", quiet: true, output: { ingestOutcome: "skipped", summary: "新增 3 行，预判没有要留的" },
    });
    expect(agent).toHaveBeenCalledTimes(2);
  } finally {
    stopWorker();
    await setImmediate();
  }
});
