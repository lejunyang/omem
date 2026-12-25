import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../../src/agents/tools.ts";
import { remember } from "../../../../../src/context/memory/store.ts";
import { fixedReadingTier } from "../../../../../src/context/sources/intake/attention.ts";
import { lastIngest } from "../../../../../src/context/sources/intake/ingest-result.ts";
import type { IngestInput } from "../../../../../src/context/sources/jobs/ingest-schedule.ts";
import { appendToSource, getSource, ingestedTo, ingestReadRanges, upsertSource } from "../../../../../src/context/sources/store.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../../../src/core/users.ts";
import { foldQueuedIngest, scheduleIngest } from "../../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, addRunEvent, getRun, listRuns } from "../../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../../src/kernel/agent/run/runner.ts";
import * as decision from "../../../../../src/kernel/asks/decision.ts";
import { insights } from "../../../../../src/loops/insights/insights.ts";
import { testApp } from "../../../../helpers.ts";
import { openBatch } from "./opened.ts";
import { answers } from "../precheck-model.ts";

const space = "personal";
let app: ReturnType<typeof testApp>;
/** 假 Agent 这一轮做的事；每一轮看到的任务。 */
let act: (runId: string, ctx: ToolContext) => void | Promise<void>;
const tasks: string[] = [];

beforeEach(() => {
  app = testApp();
  app.config.ingest.precheckAudit = 0;
  tasks.length = 0;
  act = () => {};
  vi.spyOn(decision, "decideMany").mockImplementation(async (_app, _material, questions) => answers("yes", Object.keys(questions)));
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    tasks.push(input.task);
    await act(input.runId!, { app, runId: input.runId!, spaceId: input.spaceId!, spaces: null, tools: null, actor: "agent", userId: "owner", role: "ingest" });
    return { text: "整理完了", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  app.db.close();
  await new Promise<void>(r => setImmediate(r));
});

const chat = (name: string, lines = ["周五验收"], spaceId = space) =>
  appendToSource(app, { spaceId, kind: "chat", uri: `lark:oc_${name}`, title: `项目 A ${name}`, lines }).id;
const doc = (name: string, text = "退款按未发货行算") => upsertSource(app, { spaceId: space, kind: "doc", uri: `doc:${name}`, title: name, text }).id;
const schedule = (...ids: string[]) => scheduleIngest(app, space, ids)!.id;
const queued = () => listRuns(app, { kind: "ingest", status: "queued" });
const starts = () => queued().map(r => (r.input as IngestInput).sourceStarts);
const result = (id: string) => {
  const r = one<{ result: string; skipped: string; version: string; misses: number }>(app.db, "select result, skipped, version, misses from batch_results where task='ingest' and target=?", id);
  return r && [r.skipped || r.result, r.version.split("@")[0], r.misses];
};
const wrote = (runId: string, ...refs: string[]) => remember(app, { spaceId: space, kind: "fact", content: `项目 A ${refs.join("、") || "验收"}已定`, sourceRefs: refs, runId });
async function read(id: string, signal = new AbortController().signal) {
  run(app.db, "update runs set status='running', started_at=created_at where id=?", id);
  try {
    const out = await __testHandlers.get("ingest")!({ app, run: getRun(app, id), signal, event: (type, data) => addRunEvent(app, id, type, data), output() {} });
    run(app.db, "update runs set status='done', finished_at=created_at where id=?", id);
    return out as { summary?: string } | undefined;
  } catch (e) {
    run(app.db, "update runs set status=? where id=?", signal.aborted ? "cancelled" : "failed", id);
    throw e;
  }
}

it("一批三份各记各的：写了的、看过没写的、没打开的；没打开的从原来的行进下一批，节奏各算各的", async () => {
  const a = chat("a"), b = chat("b"), c = chat("c");
  for (const id of [a, b, c]) run(app.db, "update sources set reading_empty=1 where id=?", id);
  act = runId => { openBatch(app, runId, [a, b]); wrote(runId, `src:${a}#L1`); };
  await read(schedule(a, b, c));
  expect([a, b, c].map(result)).toEqual([["wrote", "L1-L1", 0], ["nothing", "L1-L1", 0], ["missed", "L1-L1", 1]]);
  expect([a, b, c].map(id => fixedReadingTier(app, id).empty)).toEqual([0, 2, 1]);
  expect([a, b, c].map(id => ingestedTo(app, id))).toEqual([1, 1, 0]);
  expect([a, b, c].map(id => ingestReadRanges(app, id, "owner"))).toEqual([[[1, 1]], [[1, 1]], []]);
  expect(starts()).toEqual([{ [c]: 1 }]);
  expect([a, b, c].map(id => lastIngest(app, id))).toMatchObject([
    { text: "记下了东西", lines: [1, 1] }, { text: "看过，没什么可记" }, { text: "那一批没轮到它，下一批先读" },
  ]);

  // 下一批里它排在新来的前面，读过就好了。
  const d = chat("d");
  expect(scheduleIngest(app, space, [d])!.id).toBe(queued()[0].id);
  expect(queued()[0].input.sourceIds).toEqual([c, d]);
  act = runId => openBatch(app, runId);
  await read(queued()[0].id);
  expect([c, d].map(result)).toEqual([["nothing", "L1-L1", 0], ["nothing", "L1-L1", 0]]);
  expect(queued()).toEqual([]);
});

it("指不回某一份的产出算给打开过的每一份，没打开的不算", async () => {
  const a = chat("a"), b = doc("b"), c = doc("c"), old = doc("old");
  act = runId => { openBatch(app, runId, [a, b]); wrote(runId, `src:${old}#L1`); };
  await read(schedule(a, b, c));
  expect([a, b, c].map(id => result(id)![0])).toEqual(["wrote", "wrote", "missed"]);
});

it("连着两批没打开的第三次单独读，还没打开就记没看成，不再拿；有新内容又会读", async () => {
  const a = chat("a"), b = chat("b");
  act = runId => openBatch(app, runId, (getRun(app, runId).input.sourceIds as string[]).filter(id => id !== a));
  await read(schedule(a, b));
  chat("b", ["改到周六"]);
  await read(schedule(b));
  expect(result(a)).toEqual(["missed", "L1-L1", 2]);
  chat("b", ["改到周日"]);
  const alone = schedule(b);
  await read(alone);
  expect(tasks[2]).toContain(a);
  expect(tasks[2]).not.toContain(b);
  expect(result(a)).toEqual(["gave-up", "L1-L1", 0]);
  expect(lastIngest(app, a)!.text).toBe("连着三批没轮到，先放下，有新内容再读");
  expect(starts()).toEqual([{ [b]: 3 }]);
  await read(queued()[0].id);
  expect(result(b)).toEqual(["nothing", "L3-L3", 0]);
  expect(queued()).toEqual([]);
  expect(fixedReadingTier(app, a).empty).toBe(0);

  chat("a", ["上线了"]);
  schedule(a);
  expect(starts()).toEqual([{ [a]: 2 }]);
});

it("出错和取消不算没轮到，已读位置照旧由重试接着读", async () => {
  const a = chat("a"), id = schedule(a);
  act = () => { throw new Error("后端断开"); };
  await expect(read(id)).rejects.toThrow("后端断开");
  expect(result(a)).toEqual(["reading", "L1-L1", 0]);
  expect(lastIngest(app, a)!.text).toBe("没读成，那次运行出错了");
  expect([ingestedTo(app, a), queued()]).toEqual([1, []]);

  const stop = new AbortController();
  act = () => stop.abort(new Error("取消了"));
  await expect(read(id, stop.signal)).rejects.toThrow("取消了");
  expect(result(a)).toEqual(["reading", "L1-L1", 0]);
  expect(lastIngest(app, a)!.text).toBe("读到一半取消了");
  expect([ingestedTo(app, a), queued()]).toEqual([1, []]);
});

it("读的时候来了新行：读过的只让新行进下一批，没打开的连同新行从原来的行接着读", async () => {
  const a = chat("a"), b = chat("b");
  act = runId => {
    openBatch(app, runId, [a]);
    for (const name of ["a", "b"]) chat(name, ["改到周六"]);
    schedule(a, b);
  };
  await read(schedule(a, b));
  expect([a, b].map(result)).toEqual([["nothing", "L1-L1", 0], ["missed", "L1-L1", 1]]);
  expect(starts()).toEqual([{ [a]: 2, [b]: 1 }]);
  act = runId => openBatch(app, runId);
  await read(queued()[0].id);
  expect([a, b].map(result)).toEqual([["nothing", "L2-L2", 0], ["nothing", "L1-L2", 0]]);
  expect([a, b].map(id => ingestReadRanges(app, id, "owner"))).toEqual([[[1, 2]], [[1, 2]]]);
  expect(queued()).toEqual([]);
});

it("聊天只读了前一页的，后面的行进下一批", async () => {
  const a = chat("a", ["一", "二", "三", "四"]);
  act = runId => { addRunEvent(app, runId, "source-read", { source: a, from: 1, to: 2 }); wrote(runId, `src:${a}#L2`); };
  await read(schedule(a));
  expect(result(a)).toEqual(["wrote", "L1-L2", 0]);
  expect(starts()).toEqual([{ [a]: 3 }]);
  act = runId => openBatch(app, runId);
  await read(queued()[0].id);
  expect(result(a)).toEqual(["nothing", "L3-L4", 0]);
  expect(ingestReadRanges(app, a, "owner")).toEqual([[1, 4]]);
});

it("重启后同一次运行接着跑：写过东西的不再读，停机时的新行另排；只打开过的照常再读", async () => {
  const a = chat("a"), b = chat("b"), c = doc("c"), id = schedule(a, b, c);
  act = runId => { openBatch(app, runId, [a, b, c]); wrote(runId, `src:${a}#L1`); wrote(runId, `src:${c}#L1`); throw new Error("服务停了"); };
  await expect(read(id)).rejects.toThrow("服务停了");
  run(app.db, "update runs set status='queued' where id=?", id);
  chat("a", ["改到周六"]);
  schedule(a);
  foldQueuedIngest(app);
  act = () => {};
  await read(id);
  expect(tasks[1]).toContain(b);
  for (const done of [a, c]) expect(tasks[1]).not.toContain(done);
  expect([a, b, c].map(result)).toEqual([["wrote", "L1-L1", 0], ["nothing", "L1-L1", 0], ["wrote", "L1-L1", 0]]);
  expect(starts()).toEqual([{ [a]: 2 }]);
  expect(all(app.db, "select 1 from run_events where run_id=? and type='status' and data like '%不再读第二遍%'", id)).toHaveLength(1);
});

/** 服务重启：这次运行的 Agent 会话还留着，等它接着做（runs.ts markRestarted）。 */
const cutOff = (id: string) => run(app.db, `update runs set status='queued', started_at=null,
  input=json_set(input,'$.restarted',json('{"at":"2026-01-01T00:00:00Z","writes":0,"sessionId":"s1","profileId":"fake","cwd":"."}')) where id=?`, id);

it("重启后要接着原会话做的那次，不并进别的批次，也不收新材料", async () => {
  const a = chat("a"), b = chat("b"), c = chat("c"), first = schedule(a);
  run(app.db, "update runs set status='running', started_at=created_at where id=?", first);
  const second = schedule(b);
  expect(second).not.toBe(first);
  cutOff(first);
  foldQueuedIngest(app);
  expect(schedule(c)).toBe(second);
  expect(queued().map(r => (r.input as IngestInput).sourceIds).sort()).toEqual([[a], [b, c]].sort());
  act = runId => openBatch(app, runId);
  await read(first);
  await read(second);
  expect([a, b, c].map(result)).toEqual([a, b, c].map(() => ["nothing", "L1-L1", 0]));
});

it("没有会话可接的，重启后照常并成一批", () => {
  const a = chat("a"), b = chat("b"), first = schedule(a);
  run(app.db, "update runs set status='running' where id=?", first);
  schedule(b);
  run(app.db, "update runs set status='queued', input=json_set(input,'$.restarted',json('{\"at\":\"2026-01-01T00:00:00Z\",\"writes\":0}')) where id=?", first);
  foldQueuedIngest(app);
  expect(queued().map(r => (r.input as IngestInput).sourceIds)).toEqual([[a, b]]);
});

it("没轮到的放回队列时不带上这次的重启标记，下一批不会去接它的会话", async () => {
  const a = chat("a"), b = chat("b"), first = schedule(a, b);
  cutOff(first);
  act = runId => openBatch(app, runId, [a]);
  await read(first);
  expect(getRun(app, first).input.restarted).toBeTruthy();
  const [next] = queued();
  expect((next.input as IngestInput).sourceIds).toEqual([b]);
  expect(next.input).not.toHaveProperty("restarted");
  const c = chat("c");
  expect(schedule(c)).toBe(next.id);
});

it("重启前整批都写完了，就不再起 Agent", async () => {
  const a = chat("a"), id = schedule(a);
  act = runId => { openBatch(app, runId); wrote(runId, `src:${a}#L1`); throw new Error("服务停了"); };
  await expect(read(id)).rejects.toThrow("服务停了");
  expect(await read(id)).toMatchObject({ summary: "这批在重启前已经读完，写下的都在" });
  expect(tasks).toHaveLength(1);
  expect([result(a), queued()]).toEqual([["wrote", "L1-L1", 0], []]);
});

it("没细读的也留原因：粗看过没有要留的、归到别的空间的", async () => {
  const a = chat("a");
  vi.mocked(decision.decideMany).mockImplementation(async (_app, _material, questions) => answers("no", Object.keys(questions)));
  await read(schedule(a));
  expect(tasks).toEqual([]);
  expect(result(a)).toEqual(["judged", "L1-L1", 0]);
  expect(lastIngest(app, a)).toMatchObject({ text: "先粗看过，没有要留的", lines: [1, 1] });

  createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  const b = upsertSource(app, { spaceId: space, kind: "doc", uri: "doc:b", title: "退款方案", text: "项目 A 的退款接口周五上线", archive: true }).id;
  act = async (_run, ctx) => {
    const out = await callTool({ ...ctx, spaces: [space], writable: [space] }, "classify_source", { source_id: b, hash: getSource(app, b).hash, space: "project", reason: "说的是项目 A", verdict: "business" });
    expect(out.isError, out.text).toBe(false);
  };
  await read(schedule(b));
  expect(getSource(app, b).spaceId).toBe("project");
  expect(result(b)![0]).toBe("moved");
});

it("一个群几个人各存一份：读的那份没打开，它的行还归它，下一批读到；别的副本记“另一份在读”", async () => {
  createUser(app, { id: "ann", name: "小安" });
  const lines = ["[2026-12-01 10:01] 小王: 周三上线 (om_1)", "[2026-12-01 10:02] 小林: 好 (om_2)"];
  const copy = (spaceId: string) => upsertSource(app, { spaceId, kind: "chat", uri: "lark:oc_g", title: "项目 A 群", text: lines.join("\n"), meta: { chatId: "oc_g", chatMode: "group", appendedFrom: 1 } }).id;
  const mine = copy(space), hers = copy(personalSpaceId("ann"));
  await read(scheduleIngest(app, space, [mine])!.id);
  expect(result(mine)).toEqual(["missed", "L1-L2", 1]);
  const other = scheduleIngest(app, personalSpaceId("ann"), [hers]);
  if (other) await read(other.id);
  act = runId => openBatch(app, runId);
  await read(listRuns(app, { kind: "ingest", status: "queued" }).find(r => r.spaceId === space)!.id);
  expect(result(mine)).toEqual(["nothing", "L1-L2", 0]);
  expect(result(hers)?.[0]).toBe(other ? "copy" : undefined);
  expect(all(app.db, "select distinct source_id, run_id is null free from chat_reads")).toEqual([{ source_id: mine, free: 0 }]);
});

it("数据页按条列出新材料精读，筛掉的点开看原因", async () => {
  const a = chat("a"), b = doc("b"), c = doc("c");
  act = runId => { openBatch(app, runId, [a, b]); wrote(runId, `src:${a}#L1`); };
  await read(schedule(a, b, c));
  vi.mocked(decision.decideMany).mockImplementation(async (_app, _material, questions) => answers("no", Object.keys(questions)));
  const d = chat("d");
  // 没打开的那份是文档，混在一起不做粗看；先读掉它。
  act = runId => openBatch(app, runId);
  await read(queued()[0].id);
  await read(schedule(d));
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: app.config.timezone }).format(new Date());
  const { metrics } = insights(app, "owner", { from: today, to: today }, { sections: ["yield"] }).sections[0];
  const cells = Object.fromEntries(metrics.filter(m => m.cell?.row === "新材料精读").map(m => [m.cell!.col, m.value]));
  expect(cells).toEqual({ 等着: 0, 看了: 3, 记下了: 1, 没什么可记: 2, 这次没轮到: 0, 没看成: 0, 筛掉: 1 });
  expect(metrics.find(m => m.key === "yield:items:ingest:skipped")!.note).toContain("先粗看过，没有要留的 1 条");
});
