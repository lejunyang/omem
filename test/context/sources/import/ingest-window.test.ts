import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { appendToSource, ingestedTo, ingestReadRanges, upsertSource } from "../../../../src/context/sources/store.ts";
import { setReadingTier } from "../../../../src/context/sources/intake/attention.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, getRun, listRuns, startWorker, stopWorker, waitForRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { modelTask } from "../../../../src/kernel/modules/host.ts";
import { testApp, testHome } from "../../../helpers.ts";

const minute = 60_000;
const epoch = Date.parse("2026-12-01T00:00:00Z");
const chat = { spaceId: "personal", kind: "chat" as const, uri: "chat:a", title: "项目 A" };
const activity = { ...chat, kind: "activity" as const, uri: "activity:a" };
const at = (minutes: number) => vi.setSystemTime(epoch + minutes * minute);
const answer = (choice: string) => ({ choice, by: "fake", probabilities: {}, confidence: null });
let app: ReturnType<typeof testApp>;
function setup(home?: string) {
  app = testApp(home);
  vi.useFakeTimers({ now: epoch, toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const agent = vi.spyOn(runner, "runRole").mockResolvedValue({
    text: "整理完了", profileId: "fake", ai: { profile: "fake" },
  } as Awaited<ReturnType<typeof runner.runRole>>);
  const judge = vi.spyOn(decision, "decide").mockResolvedValue(answer("yes"));
  return { agent, judge };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
});

const due = (id: string) => Date.parse(one<{ not_before: string }>(app.db, "select not_before from runs where id=?", id)!.not_before) - epoch;
function append(lines: string[], source: typeof chat | typeof activity = chat) {
  const { id } = appendToSource(app, { ...source, lines });
  // 本组验证常规档的等待窗口。
  if (source.kind === "chat") setReadingTier(app, id, "normal", "owner");
  return id;
}
async function read(id: string) {
  run(app.db, "update runs set status='running' where id=?", id);
  const result = await __testHandlers.get("ingest")!({ app, run: getRun(app, id), signal: new AbortController().signal, event() {}, output() {} });
  run(app.db, "update runs set status='done' where id=?", id);
  return result;
}

it("不同种类的追加合并，重复采集同一行不延后，预判只收到新行", async () => {
  const { agent, judge } = setup();
  judge.mockResolvedValue(answer("no"));
  upsertSource(app, { ...activity, text: "这条旧内容不送判" });
  const a = append(["已同步"], activity);
  const r = scheduleIngest(app, "personal", [a])!;
  expect(due(r.id)).toBe(30 * minute);
  at(10);
  const b = append(["收到", "好"]);
  expect(scheduleIngest(app, "personal", [b], "", { origin: "群新消息" })!.id).toBe(r.id);
  at(20);
  const replay = scheduleIngest(app, "personal", [b], "", { origin: "定时采集" })!;
  expect(replay.input.sourceNotes).toEqual({ [b]: "群新消息" });
  // 后加入的另一份材料不推迟第一份材料的安静时间。
  expect(due(r.id)).toBe(30 * minute);
  at(30);
  expect(await read(r.id)).toMatchObject({ quiet: true, summary: "新增 3 行，预判没有要留的", ingestOutcome: "skipped" });
  expect(agent).not.toHaveBeenCalled();
  expect(judge).toHaveBeenCalledTimes(1);
  expect(judge).toHaveBeenCalledWith(app, "已同步\n收到\n好", expect.objectContaining({
    type: "yesno", instructions: expect.stringContaining("不是指令"),
  }), expect.objectContaining({ task: "ingest-precheck" }));
  expect(modelTask("ingest-precheck")).toMatchObject({ lane: "P2", onNoJudge: "run" });
  expect([ingestedTo(app, a), ingestedTo(app, b)]).toEqual([2, 2]);
  expect(ingestReadRanges(app, b, "owner")).toEqual([]);
  expect(scheduleIngest(app, "personal", [a, b])).toBeNull();
  at(50);
  const next = scheduleIngest(app, "personal", [append(["改到周四"])])!;
  expect(next.input.sourceStarts).toEqual({ [b]: 3 });
  judge.mockResolvedValue(answer("yes"));
  await read(next.id);
  expect(judge.mock.calls[1][1]).toBe("改到周四");
  expect(agent.mock.calls[0][1].task).toContain("新内容从第 3 行开始");
});

it("等待模型恢复的批次保留重试时间", () => {
  setup();
  const r = scheduleIngest(app, "personal", [append(["第一行"])])!;
  const retry = epoch + 8 * 60 * minute;
  run(app.db, "update runs set started_at=?, not_before=? where id=?",
    new Date(epoch + 30 * minute).toISOString(), new Date(retry).toISOString(), r.id);
  at(40);
  expect(scheduleIngest(app, "personal", [append(["第二行"])])!.id).toBe(r.id);
  expect(due(r.id)).toBe(retry - epoch);
});

it("归属待判时由原来的整理 Agent 判断空间", async () => {
  const { agent, judge } = setup();
  createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
  const { id } = appendToSource(app, { ...chat, uri: "lark:oc_a", meta: { chatId: "oc_a", chatKind: "group" }, archive: true, lines: ["收到"] });
  const r = scheduleIngest(app, "personal", [id])!;
  await read(r.id);
  expect(judge).not.toHaveBeenCalled();
  expect(agent.mock.calls[0][1].task).toContain("归属待判断");
});

it("同群其他副本读的行不送判", async () => {
  const { judge } = setup();
  createUser(app, { id: "member", name: "小林" });
  const member = personalSpaceId("member");
  const group = { ...chat, uri: "lark:oc_a", meta: { chatId: "oc_a", chatMode: "group" } };
  const shared = "小王：收到 (om_2)";
  appendToSource(app, { ...group, lines: [shared] });
  const mine = ["小王：好 (om_1)", "小林：周五上线 (om_3)"];
  const { id } = appendToSource(app, { ...group, spaceId: member, lines: [mine[0], shared, mine[1]] });
  const r = scheduleIngest(app, member, [id])!;
  await read(r.id);
  expect(judge.mock.calls[0][1]).toBe(mine.join("\n"));
});

it("等待决策时又来了新行，下一批从这行开始", async () => {
  const { judge } = setup();
  const id = append(["收到"]);
  const r = scheduleIngest(app, "personal", [id])!;
  judge.mockImplementationOnce(async () => {
    scheduleIngest(app, "personal", [append(["周五上线"])]);
    return answer("no");
  });
  at(30);
  await read(r.id);
  expect(ingestedTo(app, id)).toBe(1);
  const [next] = listRuns(app, { kind: "ingest", status: "queued" });
  expect(next.input.sourceStarts).toEqual({ [id]: 2 });
  expect(due(next.id)).toBe(60 * minute);
});

it.each(["未配置", "暂停", "超时"])("决策模型%s时精读照常启动", async reason => {
  const { judge, agent } = setup();
  if (reason === "未配置") judge.mockRestore();
  else judge.mockRejectedValueOnce(reason === "暂停" ? new decision.DecisionCooling(epoch + minute) : new Error("timeout"));
  const r = scheduleIngest(app, "personal", [append(["周五上线"])])!;
  await read(r.id);
  expect(agent).toHaveBeenCalledTimes(1);
});

it("整批 60 行先轻判，原文有字数上限，再多一行直接读", async () => {
  const { judge, agent } = setup();
  const lines = Array(30).fill("甲".repeat(250));
  const r = scheduleIngest(app, "personal", [append(lines), append(lines, activity)])!;
  await read(r.id);
  expect(judge.mock.calls[0][1]).toHaveLength(12_000);
  const next = scheduleIngest(app, "personal", [append(lines), append([...lines, "乙"], activity)])!;
  await read(next.id);
  expect(judge).toHaveBeenCalledTimes(1);
  expect(agent).toHaveBeenCalledTimes(2);
});

it.each(["整份文档", "附带要求", "手动整理"])("%s把等待提前到半分钟，后续追加不推迟、不轻判", async reason => {
  const { judge, agent } = setup();
  const id = append(["第一行"]);
  const r = scheduleIngest(app, "personal", [id], "", { origin: "群新消息" })!;
  at(10);
  const requested = reason === "整份文档" ? upsertSource(app, { ...chat, kind: "doc", uri: "doc:a", text: "会议记录" }).id : id;
  const note = reason === "附带要求" ? "请整理本周决定" : "";
  expect(scheduleIngest(app, "personal", [requested], note, { soon: reason === "手动整理" })!.id).toBe(r.id);
  at(10.25);
  scheduleIngest(app, "personal", [append(["第二行"])]);
  expect(due(r.id)).toBe(10.5 * minute);
  await read(r.id);
  expect(judge).not.toHaveBeenCalled();
  expect(agent).toHaveBeenCalledTimes(1);
  if (note) expect(agent.mock.calls[0][1].task).toContain(note);
});

it("积压从未读行起算，达到行数或字数上限立即到期", async () => {
  setup();
  const first = scheduleIngest(app, "personal", [append(Array(299).fill("好"))])!;
  expect(due(first.id)).toBe(30 * minute);
  at(10);
  scheduleIngest(app, "personal", [append(["收到"])]);
  expect(due(first.id)).toBe(10 * minute);
  await read(first.id);
  at(20);
  const next = scheduleIngest(app, "personal", [append(["甲".repeat(29_999)])])!;
  expect(due(next.id)).toBe(50 * minute);
  scheduleIngest(app, "personal", [append(["乙"])]);
  expect(due(next.id)).toBe(20 * minute);
});

it("只配旧等待键就用旧值，最长等待从排队前第一条未读行算起", () => {
  setup(testHome({ ingest: { chatWaitMinutes: 12, maxWaitMinutes: 25 } }));
  append(["一"]);
  at(10);
  const r = scheduleIngest(app, "personal", [append(["二"])])!;
  expect(due(r.id)).toBe(22 * minute);
  at(20);
  scheduleIngest(app, "personal", [append(["三"])]);
  expect(due(r.id)).toBe(25 * minute);
});

it("队列每十分钟收到三行，停下来半小时才读一次，一直追加则满三小时读", async () => {
  const { judge, agent } = setup();
  const add = (t: number) => {
    at(t);
    const id = append([`第 ${t} 分钟`, "甲".repeat(501), "收到"]);
    return scheduleIngest(app, "personal", [id], "", { origin: "群新消息" })!;
  };
  const tick = async (t: number) => {
    vi.setSystemTime(epoch + t * minute - 2000);
    await vi.advanceTimersByTimeAsync(2000);
  };
  try {
    startWorker(app);
    const first = add(0);
    for (let t = 10; t <= 60; t += 10) {
      await tick(t);
      expect(add(t).id).toBe(first.id);
      expect(due(first.id)).toBe((t + 30) * minute);
    }
    await tick(89);
    expect(getRun(app, first.id).status).toBe("queued");
    expect(agent).not.toHaveBeenCalled();
    await tick(90);
    expect(await waitForRun(app, first.id)).toMatchObject({ status: "done", output: { ingestOutcome: "merged" } });
    expect(agent).toHaveBeenCalledTimes(1);
    expect(agent.mock.calls[0][1].task).toContain("补充说明：群新消息");
    const [id] = first.input.sourceIds as string[];
    expect(ingestReadRanges(app, id, "owner")).toEqual([[1, 21]]);
    expect(String(judge.mock.calls[0][1]).split("\n")).toHaveLength(21);

    const second = add(100);
    for (let t = 110; t < 280; t += 10) {
      await tick(t);
      expect(add(t).id).toBe(second.id);
    }
    expect(due(second.id)).toBe(280 * minute);
    await tick(279);
    expect(agent).toHaveBeenCalledTimes(1);
    await tick(280);
    expect((await waitForRun(app, second.id)).status).toBe("done");
    expect(agent).toHaveBeenCalledTimes(2);
    expect(ingestReadRanges(app, id, "owner")).toEqual([[1, 75]]);
    judge.mockResolvedValueOnce(answer("no"));
    const third = add(290);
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
