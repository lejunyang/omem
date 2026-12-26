import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setAttention, setReadingTier } from "../../../../src/context/sources/intake/attention.ts";
import { readingDetails } from "../../../../src/context/sources/intake/reading.ts";
import { retimeIngest } from "../../../../src/context/sources/jobs/ingest.ts";
import { appendToSource, getSource, ingestedTo } from "../../../../src/context/sources/store.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, addRunEvent, createRun, getRun, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { testApp, testHome } from "../../../helpers.ts";
import { answers } from "./precheck-model.ts";
import { openBatch } from "./results/opened.ts";

const space = "personal";
const epoch = Date.parse("2026-12-01T11:00:00Z");
const minute = 60_000;
const midnight = epoch + 240 * minute;
let app: Awaited<ReturnType<typeof testApp>>;
const append = async (uri: string, lines = ["周五验收"]) =>
  (await appendToSource(app, { spaceId: space, kind: "chat", title: "项目 A", uri, lines })).id;
const due = async (id: string) => Date.parse((await one<{ not_before: string }>(app.db, "select not_before from runs where id=?", id))!.not_before);
const details = async (id: string) => readingDetails(app, await getSource(app, id), "owner");

beforeEach(async () => {
  app = await testApp(await testHome({ timezone: "Asia/Tokyo" }));
  vi.useFakeTimers({ now: epoch, toFake: ["Date", "setTimeout", "clearTimeout"] });
  app.config.ingest.precheckAudit = 0;
  vi.spyOn(decision, "decideMany").mockResolvedValue(answers("yes"));
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    await addRunEvent(app, input.runId!, "prompt", {});
    await openBatch(app, input.runId!);
    return { text: "已整理", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
});

async function read(id: string) {
  await run(app.db, "update runs set status='running' where id=?", id);
  await __testHandlers.get("ingest")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event() {}, output() {} });
  await run(app.db, "update runs set status='done' where id=?", id);
}

it.each(["reference", "ignore"] as const)("关注级别 %s 只入库，沿用跳过和游标", async level => {
  const id = await append("chat:a");
  await setAttention(app, [id], level, "member");
  expect(await details(id)).toEqual({ tier: "store", reason: level === "ignore" ? "关注级别为忽略" : "关注级别为仅检索", fixed: false, readsToday: 0,
    demoted: { active: false, count: 0 }, temporary: null });
  expect(await scheduleIngest(app, space, [id])).toBeNull();
  expect(await ingestedTo(app, id)).toBe(1);
});

it("汇总和跟在一起按最早到期，两份一起读，汇总再追加也不推迟", async () => {
  const a = await append("chat:a"), b = await append("chat:b");
  await setReadingTier(app, a, "follow", "member");
  const first = (await scheduleIngest(app, space, [b]))!;
  expect(await due(first.id)).toBe(epoch + 240 * minute);
  const batch = (await scheduleIngest(app, space, [a]))!;
  expect(batch.id).toBe(first.id);
  expect(batch.input.readingTiers).toEqual({
    [a]: { tier: "follow", reason: "成员手动固定", mode: "fixed" },
    [b]: { tier: "digest", reason: "近 14 天没有发言或被 @ 的记录", mode: "auto" },
  });
  vi.setSystemTime(epoch + 5 * minute);
  await scheduleIngest(app, space, [await append("chat:b")]);
  expect(await due(first.id)).toBe(epoch + 10 * minute);
  vi.setSystemTime(await due(first.id));
  await read(batch.id);
  expect(runner.runRole).toHaveBeenCalledTimes(1);
  expect([await ingestedTo(app, a), await ingestedTo(app, b)]).toEqual([1, 2]);
  expect([(await details(a)).readsToday, (await details(b)).readsToday]).toEqual([1, 1]);
});

it("固定或解除档位同步调整正在等待的批次，只入库的材料退出批次", async () => {
  const a = await append("chat:a"), b = await append("chat:b");
  const batch = (await scheduleIngest(app, space, [a, b]))!;
  const pin = async (id: string, tier: "follow" | "store" | null) => {
    await setReadingTier(app, id, tier, "member");
    await retimeIngest(app, await getSource(app, id));
  };
  vi.setSystemTime(epoch + 5 * minute);
  await pin(a, "follow");
  expect(await due(batch.id)).toBe(epoch + 10 * minute);
  await pin(a, null);
  expect(await due(batch.id)).toBe(epoch + 240 * minute);
  await pin(a, "follow");
  await pin(a, "store");
  expect(await due(batch.id)).toBe(epoch + 240 * minute);
  expect((await getRun(app, batch.id)).input.sourceIds).toEqual([b]);
  expect(await ingestedTo(app, a)).toBe(1);
  await pin(b, "store");
  expect((await getRun(app, batch.id)).status).toBe("cancelled");
});

async function cappedSource() {
  const id = await append("chat:a");
  await setReadingTier(app, id, "normal", "owner");
  for (let i = 0; i < 6; ++i) {
    const job = await createRun(app, { kind: "ingest", title: "整理", spaceId: space, userId: "owner", input: { sourceIds: [id] } });
    await run(app.db, "update runs set status='done' where id=?", job.id);
    await addRunEvent(app, job.id, "prompt", {});
    await addRunEvent(app, job.id, "prompt", {});
  }
  return id;
}

it("常规档第七次等到实例午夜，积压和其他材料都不能带它提前读", async () => {
  const a = await cappedSource();
  await append("chat:a", Array(300).fill("好"));
  const job = (await scheduleIngest(app, space, [a]))!;
  expect(await details(a)).toEqual({ tier: "normal", reason: "本人手动固定", fixed: true, readsToday: 6,
    demoted: { active: false, count: 0 }, temporary: null });
  expect(await due(job.id)).toBe(midnight);
  const b = await append("chat:b");
  await setReadingTier(app, b, "follow", "member");
  expect((await scheduleIngest(app, space, [b]))!.id).toBe(job.id);
  expect(await due(job.id)).toBe(epoch + 10 * minute);
  vi.setSystemTime(await due(job.id));
  await read(job.id);
  expect((await getRun(app, job.id)).input.readingTiers).toEqual({ [b]: { tier: "follow", reason: "成员手动固定", mode: "fixed" } });
  expect(await ingestedTo(app, a)).toBe(0);
  const [next] = await listRuns(app, { kind: "ingest", status: "queued" });
  expect(await due(next.id)).toBe(midnight);
  vi.setSystemTime(midnight);
  expect((await details(a)).readsToday).toBe(0);
  await read(next.id);
  expect(await ingestedTo(app, a)).toBe(301);
  expect((await details(a)).readsToday).toBe(1);
});

it.each(["手动整理", "附带要求"])("%s可以读到上限的材料", async mode => {
  const id = await cappedSource();
  const job = (await scheduleIngest(app, space, [id]))!;
  const explicit = (await scheduleIngest(app, space, [id], mode === "附带要求" ? "整理进度" : "", { soon: mode === "手动整理" }))!;
  expect(explicit.id).toBe(job.id);
  expect(await due(job.id)).toBe(epoch + 30_000);
  vi.setSystemTime(await due(job.id));
  await read(job.id);
  expect(decision.decideMany).not.toHaveBeenCalled();
  expect((await details(id)).readsToday).toBe(7);
});

it("排队、轻判跳过和其他人的精读都不计入本人的次数", async () => {
  const id = await append("chat:a");
  await createUser(app, { id: "lin", name: "小林" });
  const other = await createRun(app, { kind: "ingest", title: "整理", userId: "lin", input: { sourceIds: [id] } });
  await addRunEvent(app, other.id, "prompt", {});
  const job = (await scheduleIngest(app, space, [id]))!;
  expect((await details(id)).readsToday).toBe(0);
  vi.mocked(decision.decideMany).mockResolvedValue(answers("no"));
  await read(job.id);
  expect(await ingestedTo(app, id)).toBe(1);
  expect((await details(id)).readsToday).toBe(0);
});
