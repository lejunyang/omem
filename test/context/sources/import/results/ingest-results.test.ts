import { seqMap } from "../../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../../src/agents/tools.ts";
import { remember } from "../../../../../src/context/memory/store.ts";
import { fixedReadingTier } from "../../../../../src/context/sources/intake/attention.ts";
import { lastIngest } from "../../../../../src/context/sources/intake/ingest-result.ts";
import type { IngestInput } from "../../../../../src/context/sources/jobs/ingest-schedule.ts";
import { appendToSource, getSource, ingestedTo, ingestReadRanges, upsertSource } from "../../../../../src/context/sources/store.ts";
import { all, one, run, dbLater } from "../../../../../src/core/db.ts";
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
let app: Awaited<ReturnType<typeof testApp>>;
/** 假 Agent 这一轮做的事；每一轮看到的任务。 */
let act: (runId: string, ctx: ToolContext) => void | Promise<void>;
const tasks: string[] = [];

beforeEach(async () => {
  app = await testApp();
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

const chat = async (name: string, lines = ["周五验收"], spaceId = space) =>
  (await appendToSource(app, { spaceId, kind: "chat", uri: `lark:oc_${name}`, title: `项目 A ${name}`, lines })).id;
const doc = async (name: string, text = "退款按未发货行算") => (await upsertSource(app, { spaceId: space, kind: "doc", uri: `doc:${name}`, title: name, text })).id;
const schedule = async (...ids: string[]) => (await scheduleIngest(app, space, ids))!.id;
const queued = () => listRuns(app, { kind: "ingest", status: "queued" });
const starts = async () => (await queued()).map(r => (r.input as IngestInput).sourceStarts);
const result = async (id: string) => {
  const r = await one<{ result: string; skipped: string; version: string; misses: number }>(app.db, "select result, skipped, version, misses from batch_results where task='ingest' and target=?", id);
  return r && [r.skipped || r.result, r.version.split("@")[0], r.misses];
};
const wrote = (runId: string, ...refs: string[]) => remember(app, { spaceId: space, kind: "fact", content: `项目 A ${refs.join("、") || "验收"}已定`, sourceRefs: refs, runId });
async function read(id: string, signal = new AbortController().signal) {
  await run(app.db, "update runs set status='running', started_at=created_at where id=?", id);
  try {
    const out = await __testHandlers.get("ingest")!({ app, run: await getRun(app, id), signal, event: (type, data) => dbLater(() => addRunEvent(app, id, type, data)), output() {} });
    await run(app.db, "update runs set status='done', finished_at=created_at where id=?", id);
    return out as { summary?: string } | undefined;
  } catch (e) {
    await run(app.db, "update runs set status=? where id=?", signal.aborted ? "cancelled" : "failed", id);
    throw e;
  }
}

it("一批三份各记各的：写了的、看过没写的、没打开的；没打开的从原来的行进下一批，节奏各算各的", async () => {
  const a = await chat("a"), b = await chat("b"), c = await chat("c");
  for (const id of [a, b, c]) await run(app.db, "update sources set reading_empty=1 where id=?", id);
  act = async runId => { await openBatch(app, runId, [a, b]); await wrote(runId, `src:${a}#L1`); };
  await read(await schedule(a, b, c));
  expect(await seqMap([a, b, c], result)).toEqual([["wrote", "L1-L1", 0], ["nothing", "L1-L1", 0], ["missed", "L1-L1", 1]]);
  expect(await seqMap([a, b, c], async id => (await fixedReadingTier(app, id)).empty)).toEqual([0, 2, 1]);
  expect(await seqMap([a, b, c], id => ingestedTo(app, id))).toEqual([1, 1, 0]);
  expect(await seqMap([a, b, c], id => ingestReadRanges(app, id, "owner"))).toEqual([[[1, 1]], [[1, 1]], []]);
  expect(await starts()).toEqual([{ [c]: 1 }]);
  expect(await seqMap([a, b, c], id => lastIngest(app, id))).toMatchObject([
    { text: "记下了东西", lines: [1, 1] }, { text: "看过，没什么可记" }, { text: "那一批没轮到它，下一批先读" },
  ]);

  // 下一批里它排在新来的前面，读过就好了。
  const d = await chat("d");
  expect((await scheduleIngest(app, space, [d]))!.id).toBe((await queued())[0].id);
  expect((await queued())[0].input.sourceIds).toEqual([c, d]);
  act = runId => openBatch(app, runId);
  await read((await queued())[0].id);
  expect(await seqMap([c, d], result)).toEqual([["nothing", "L1-L1", 0], ["nothing", "L1-L1", 0]]);
  expect(await queued()).toEqual([]);
});

it("指不回某一份的产出算给打开过的每一份，没打开的不算", async () => {
  const a = await chat("a"), b = await doc("b"), c = await doc("c"), old = await doc("old");
  act = async runId => { await openBatch(app, runId, [a, b]); await wrote(runId, `src:${old}#L1`); };
  await read(await schedule(a, b, c));
  expect(await seqMap([a, b, c], async id => (await result(id))![0])).toEqual(["wrote", "wrote", "missed"]);
});

it("连着两批没打开的第三次单独读，还没打开就记没看成，不再拿；有新内容又会读", async () => {
  const a = await chat("a"), b = await chat("b");
  act = async runId => openBatch(app, runId, ((await getRun(app, runId)).input.sourceIds as string[]).filter(id => id !== a));
  await read(await schedule(a, b));
  await chat("b", ["改到周六"]);
  await read(await schedule(b));
  expect(await result(a)).toEqual(["missed", "L1-L1", 2]);
  await chat("b", ["改到周日"]);
  const alone = await schedule(b);
  await read(alone);
  expect(tasks[2]).toContain(a);
  expect(tasks[2]).not.toContain(b);
  expect(await result(a)).toEqual(["gave-up", "L1-L1", 0]);
  expect((await lastIngest(app, a))!.text).toBe("连着三批没轮到，先放下，有新内容再读");
  expect(await starts()).toEqual([{ [b]: 3 }]);
  await read((await queued())[0].id);
  expect(await result(b)).toEqual(["nothing", "L3-L3", 0]);
  expect(await queued()).toEqual([]);
  expect((await fixedReadingTier(app, a)).empty).toBe(0);

  await chat("a", ["上线了"]);
  await schedule(a);
  expect(await starts()).toEqual([{ [a]: 2 }]);
});

it("出错和取消不算没轮到，已读位置照旧由重试接着读", async () => {
  const a = await chat("a"), id = await schedule(a);
  act = () => { throw new Error("后端断开"); };
  await expect(read(id)).rejects.toThrow("后端断开");
  expect(await result(a)).toEqual(["reading", "L1-L1", 0]);
  expect((await lastIngest(app, a))!.text).toBe("没读成，那次运行出错了");
  expect([await ingestedTo(app, a), await queued()]).toEqual([1, []]);

  const stop = new AbortController();
  act = () => stop.abort(new Error("取消了"));
  await expect(read(id, stop.signal)).rejects.toThrow("取消了");
  expect(await result(a)).toEqual(["reading", "L1-L1", 0]);
  expect((await lastIngest(app, a))!.text).toBe("读到一半取消了");
  expect([await ingestedTo(app, a), await queued()]).toEqual([1, []]);
});

it("读的时候来了新行：读过的只让新行进下一批，没打开的连同新行从原来的行接着读", async () => {
  const a = await chat("a"), b = await chat("b");
  act = async runId => {
    await openBatch(app, runId, [a]);
    for (const name of ["a", "b"]) await chat(name, ["改到周六"]);
    await schedule(a, b);
  };
  await read(await schedule(a, b));
  expect(await seqMap([a, b], result)).toEqual([["nothing", "L1-L1", 0], ["missed", "L1-L1", 1]]);
  expect(await starts()).toEqual([{ [a]: 2, [b]: 1 }]);
  act = runId => openBatch(app, runId);
  await read((await queued())[0].id);
  expect(await seqMap([a, b], result)).toEqual([["nothing", "L2-L2", 0], ["nothing", "L1-L2", 0]]);
  expect(await seqMap([a, b], id => ingestReadRanges(app, id, "owner"))).toEqual([[[1, 2]], [[1, 2]]]);
  expect(await queued()).toEqual([]);
});

it("聊天只读了前一页的，后面的行进下一批", async () => {
  const a = await chat("a", ["一", "二", "三", "四"]);
  act = async runId => { await addRunEvent(app, runId, "source-read", { source: a, from: 1, to: 2 }); await wrote(runId, `src:${a}#L2`); };
  await read(await schedule(a));
  expect(await result(a)).toEqual(["wrote", "L1-L2", 0]);
  expect(await starts()).toEqual([{ [a]: 3 }]);
  act = runId => openBatch(app, runId);
  await read((await queued())[0].id);
  expect(await result(a)).toEqual(["nothing", "L3-L4", 0]);
  expect(await ingestReadRanges(app, a, "owner")).toEqual([[1, 4]]);
});

it("重启后同一次运行接着跑：写过东西的不再读，停机时的新行另排；只打开过的照常再读", async () => {
  const a = await chat("a"), b = await chat("b"), c = await doc("c"), id = await schedule(a, b, c);
  act = async runId => { await openBatch(app, runId, [a, b, c]); await wrote(runId, `src:${a}#L1`); await wrote(runId, `src:${c}#L1`); throw new Error("服务停了"); };
  await expect(read(id)).rejects.toThrow("服务停了");
  await run(app.db, "update runs set status='queued' where id=?", id);
  await chat("a", ["改到周六"]);
  await schedule(a);
  await foldQueuedIngest(app);
  act = () => {};
  await read(id);
  expect(tasks[1]).toContain(b);
  for (const done of [a, c]) expect(tasks[1]).not.toContain(done);
  expect(await seqMap([a, b, c], result)).toEqual([["wrote", "L1-L1", 0], ["nothing", "L1-L1", 0], ["wrote", "L1-L1", 0]]);
  expect(await starts()).toEqual([{ [a]: 2 }]);
  expect(await all(app.db, "select 1 from run_events where run_id=? and type='status' and data like '%不再读第二遍%'", id)).toHaveLength(1);
});

/** 服务重启：这次运行的 Agent 会话还留着，等它接着做（runs.ts markRestarted）。 */
const cutOff = (id: string) => run(app.db, `update runs set status='queued', started_at=null,
  input=json_set(input,'$.restarted',json('{"at":"2026-01-01T00:00:00Z","writes":0,"sessionId":"s1","profileId":"fake","cwd":"."}')) where id=?`, id);

it("重启后要接着原会话做的那次，不并进别的批次，也不收新材料", async () => {
  const a = await chat("a"), b = await chat("b"), c = await chat("c"), first = await schedule(a);
  await run(app.db, "update runs set status='running', started_at=created_at where id=?", first);
  const second = await schedule(b);
  expect(second).not.toBe(first);
  await cutOff(first);
  await foldQueuedIngest(app);
  expect(await schedule(c)).toBe(second);
  expect((await queued()).map(r => (r.input as IngestInput).sourceIds).sort()).toEqual([[a], [b, c]].sort());
  act = runId => openBatch(app, runId);
  await read(first);
  await read(second);
  expect(await seqMap([a, b, c], result)).toEqual([a, b, c].map(() => ["nothing", "L1-L1", 0]));
});

it("没有会话可接的，重启后照常并成一批", async () => {
  const a = await chat("a"), b = await chat("b"), first = await schedule(a);
  await run(app.db, "update runs set status='running' where id=?", first);
  await schedule(b);
  await run(app.db, "update runs set status='queued', input=json_set(input,'$.restarted',json('{\"at\":\"2026-01-01T00:00:00Z\",\"writes\":0}')) where id=?", first);
  await foldQueuedIngest(app);
  expect((await queued()).map(r => (r.input as IngestInput).sourceIds)).toEqual([[a, b]]);
});

it("没轮到的放回队列时不带上这次的重启标记，下一批不会去接它的会话", async () => {
  const a = await chat("a"), b = await chat("b"), first = await schedule(a, b);
  await cutOff(first);
  act = runId => openBatch(app, runId, [a]);
  await read(first);
  expect((await getRun(app, first)).input.restarted).toBeTruthy();
  const [next] = await queued();
  expect((next.input as IngestInput).sourceIds).toEqual([b]);
  expect(next.input).not.toHaveProperty("restarted");
  const c = await chat("c");
  expect(await schedule(c)).toBe(next.id);
});

it("重启前整批都写完了，就不再起 Agent", async () => {
  const a = await chat("a"), id = await schedule(a);
  act = async runId => { await openBatch(app, runId); await wrote(runId, `src:${a}#L1`); throw new Error("服务停了"); };
  await expect(read(id)).rejects.toThrow("服务停了");
  expect(await read(id)).toMatchObject({ summary: "这批在重启前已经读完，写下的都在" });
  expect(tasks).toHaveLength(1);
  expect([await result(a), await queued()]).toEqual([["wrote", "L1-L1", 0], []]);
});

it("没细读的也留原因：粗看过没有要留的、归到别的空间的", async () => {
  const a = await chat("a");
  vi.mocked(decision.decideMany).mockImplementation(async (_app, _material, questions) => answers("no", Object.keys(questions)));
  await read(await schedule(a));
  expect(tasks).toEqual([]);
  expect(await result(a)).toEqual(["judged", "L1-L1", 0]);
  expect(await lastIngest(app, a)).toMatchObject({ text: "先粗看过，没有要留的", lines: [1, 1] });

  await createSpace(app, { id: "project", name: "项目 A", kind: "project" });
  const b = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "doc:b", title: "退款方案", text: "项目 A 的退款接口周五上线", archive: true })).id;
  act = async (_run, ctx) => {
    const out = await callTool({ ...ctx, spaces: [space], writable: [space] }, "classify_source", { source_id: b, hash: (await getSource(app, b)).hash, space: "project", reason: "说的是项目 A", verdict: "business" });
    expect(out.isError, out.text).toBe(false);
  };
  await read(await schedule(b));
  expect((await getSource(app, b)).spaceId).toBe("project");
  expect((await result(b))![0]).toBe("moved");
});

it("一个群几个人各存一份：读的那份没打开，它的行还归它，下一批读到；别的副本记“另一份在读”", async () => {
  await createUser(app, { id: "ann", name: "小安" });
  const lines = ["[2026-12-01 10:01] 小王: 周三上线 (om_1)", "[2026-12-01 10:02] 小林: 好 (om_2)"];
  const copy = async (spaceId: string) => (await upsertSource(app, { spaceId, kind: "chat", uri: "lark:oc_g", title: "项目 A 群", text: lines.join("\n"), meta: { chatId: "oc_g", chatMode: "group", appendedFrom: 1 } })).id;
  const mine = await copy(space), hers = await copy(personalSpaceId("ann"));
  await read((await scheduleIngest(app, space, [mine]))!.id);
  expect(await result(mine)).toEqual(["missed", "L1-L2", 1]);
  const other = await scheduleIngest(app, personalSpaceId("ann"), [hers]);
  if (other) await read(other.id);
  act = runId => openBatch(app, runId);
  await read((await listRuns(app, { kind: "ingest", status: "queued" })).find(r => r.spaceId === space)!.id);
  expect(await result(mine)).toEqual(["nothing", "L1-L2", 0]);
  expect((await result(hers))?.[0]).toBe(other ? "copy" : undefined);
  expect(await all(app.db, "select distinct source_id, run_id is null free from chat_reads")).toEqual([{ source_id: mine, free: 0 }]);
});

it("数据页按条列出新材料精读，筛掉的点开看原因", async () => {
  const a = await chat("a"), b = await doc("b"), c = await doc("c");
  act = async runId => { await openBatch(app, runId, [a, b]); await wrote(runId, `src:${a}#L1`); };
  await read(await schedule(a, b, c));
  vi.mocked(decision.decideMany).mockImplementation(async (_app, _material, questions) => answers("no", Object.keys(questions)));
  const d = await chat("d");
  // 没打开的那份是文档，混在一起不做粗看；先读掉它。
  act = runId => openBatch(app, runId);
  await read((await queued())[0].id);
  await read(await schedule(d));
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: app.config.timezone }).format(new Date());
  const { metrics } = (await insights(app, "owner", { from: today, to: today }, { sections: ["yield"] })).sections[0];
  const cells = Object.fromEntries(metrics.filter(m => m.cell?.row === "新材料精读").map(m => [m.cell!.col, m.value]));
  expect(cells).toEqual({ 等着: 0, 看了: 3, 记下了: 1, 没什么可记: 2, 这次没轮到: 0, 没看成: 0, 筛掉: 1 });
  expect(metrics.find(m => m.key === "yield:items:ingest:skipped")!.note).toContain("先粗看过，没有要留的 1 条");
});
