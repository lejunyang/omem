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
let app: ReturnType<typeof testApp>;
const append = (uri: string, lines = ["周五验收"]) =>
  appendToSource(app, { spaceId: space, kind: "chat", title: "项目 A", uri, lines }).id;
const due = (id: string) => Date.parse(one<{ not_before: string }>(app.db, "select not_before from runs where id=?", id)!.not_before);
const details = (id: string) => readingDetails(app, getSource(app, id), "owner");

beforeEach(() => {
  app = testApp(testHome({ timezone: "Asia/Tokyo" }));
  vi.useFakeTimers({ now: epoch, toFake: ["Date", "setTimeout", "clearTimeout"] });
  app.config.ingest.precheckAudit = 0;
  vi.spyOn(decision, "decideMany").mockResolvedValue(answers("yes"));
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    addRunEvent(app, input.runId!, "prompt", {});
    openBatch(app, input.runId!);
    return { text: "已整理", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  app.db.close();
});

async function read(id: string) {
  run(app.db, "update runs set status='running' where id=?", id);
  await __testHandlers.get("ingest")!({ app, run: getRun(app, id), signal: new AbortController().signal, event() {}, output() {} });
  run(app.db, "update runs set status='done' where id=?", id);
}

it.each(["reference", "ignore"] as const)("关注级别 %s 只入库，沿用跳过和游标", level => {
  const id = append("chat:a");
  setAttention(app, [id], level, "member");
  expect(details(id)).toEqual({ tier: "store", reason: level === "ignore" ? "关注级别为忽略" : "关注级别为仅检索", fixed: false, readsToday: 0,
    demoted: { active: false, count: 0 }, temporary: null });
  expect(scheduleIngest(app, space, [id])).toBeNull();
  expect(ingestedTo(app, id)).toBe(1);
});

it("汇总和跟在一起按最早到期，两份一起读，汇总再追加也不推迟", async () => {
  const a = append("chat:a"), b = append("chat:b");
  setReadingTier(app, a, "follow", "member");
  const first = scheduleIngest(app, space, [b])!;
  expect(due(first.id)).toBe(epoch + 240 * minute);
  const batch = scheduleIngest(app, space, [a])!;
  expect(batch.id).toBe(first.id);
  expect(batch.input.readingTiers).toEqual({
    [a]: { tier: "follow", reason: "成员手动固定", mode: "fixed" },
    [b]: { tier: "digest", reason: "近 14 天没有发言或被 @ 的记录", mode: "auto" },
  });
  vi.setSystemTime(epoch + 5 * minute);
  scheduleIngest(app, space, [append("chat:b")]);
  expect(due(first.id)).toBe(epoch + 10 * minute);
  vi.setSystemTime(due(first.id));
  await read(batch.id);
  expect(runner.runRole).toHaveBeenCalledTimes(1);
  expect([ingestedTo(app, a), ingestedTo(app, b)]).toEqual([1, 2]);
  expect([details(a).readsToday, details(b).readsToday]).toEqual([1, 1]);
});

it("固定或解除档位同步调整正在等待的批次，只入库的材料退出批次", () => {
  const a = append("chat:a"), b = append("chat:b");
  const batch = scheduleIngest(app, space, [a, b])!;
  const pin = (id: string, tier: "follow" | "store" | null) => {
    setReadingTier(app, id, tier, "member");
    retimeIngest(app, getSource(app, id));
  };
  vi.setSystemTime(epoch + 5 * minute);
  pin(a, "follow");
  expect(due(batch.id)).toBe(epoch + 10 * minute);
  pin(a, null);
  expect(due(batch.id)).toBe(epoch + 240 * minute);
  pin(a, "follow");
  pin(a, "store");
  expect(due(batch.id)).toBe(epoch + 240 * minute);
  expect(getRun(app, batch.id).input.sourceIds).toEqual([b]);
  expect(ingestedTo(app, a)).toBe(1);
  pin(b, "store");
  expect(getRun(app, batch.id).status).toBe("cancelled");
});

function cappedSource() {
  const id = append("chat:a");
  setReadingTier(app, id, "normal", "owner");
  for (let i = 0; i < 6; ++i) {
    const job = createRun(app, { kind: "ingest", title: "整理", spaceId: space, userId: "owner", input: { sourceIds: [id] } });
    run(app.db, "update runs set status='done' where id=?", job.id);
    addRunEvent(app, job.id, "prompt", {});
    addRunEvent(app, job.id, "prompt", {});
  }
  return id;
}

it("常规档第七次等到实例午夜，积压和其他材料都不能带它提前读", async () => {
  const a = cappedSource();
  append("chat:a", Array(300).fill("好"));
  const job = scheduleIngest(app, space, [a])!;
  expect(details(a)).toEqual({ tier: "normal", reason: "本人手动固定", fixed: true, readsToday: 6,
    demoted: { active: false, count: 0 }, temporary: null });
  expect(due(job.id)).toBe(midnight);
  const b = append("chat:b");
  setReadingTier(app, b, "follow", "member");
  expect(scheduleIngest(app, space, [b])!.id).toBe(job.id);
  expect(due(job.id)).toBe(epoch + 10 * minute);
  vi.setSystemTime(due(job.id));
  await read(job.id);
  expect(getRun(app, job.id).input.readingTiers).toEqual({ [b]: { tier: "follow", reason: "成员手动固定", mode: "fixed" } });
  expect(ingestedTo(app, a)).toBe(0);
  const [next] = listRuns(app, { kind: "ingest", status: "queued" });
  expect(due(next.id)).toBe(midnight);
  vi.setSystemTime(midnight);
  expect(details(a).readsToday).toBe(0);
  await read(next.id);
  expect(ingestedTo(app, a)).toBe(301);
  expect(details(a).readsToday).toBe(1);
});

it.each(["手动整理", "附带要求"])("%s可以读到上限的材料", async mode => {
  const id = cappedSource();
  const job = scheduleIngest(app, space, [id])!;
  const explicit = scheduleIngest(app, space, [id], mode === "附带要求" ? "整理进度" : "", { soon: mode === "手动整理" })!;
  expect(explicit.id).toBe(job.id);
  expect(due(job.id)).toBe(epoch + 30_000);
  vi.setSystemTime(due(job.id));
  await read(job.id);
  expect(decision.decideMany).not.toHaveBeenCalled();
  expect(details(id).readsToday).toBe(7);
});

it("排队、轻判跳过和其他人的精读都不计入本人的次数", async () => {
  const id = append("chat:a");
  createUser(app, { id: "lin", name: "小林" });
  const other = createRun(app, { kind: "ingest", title: "整理", userId: "lin", input: { sourceIds: [id] } });
  addRunEvent(app, other.id, "prompt", {});
  const job = scheduleIngest(app, space, [id])!;
  expect(details(id).readsToday).toBe(0);
  vi.mocked(decision.decideMany).mockResolvedValue(answers("no"));
  await read(job.id);
  expect(ingestedTo(app, id)).toBe(1);
  expect(details(id).readsToday).toBe(0);
});
