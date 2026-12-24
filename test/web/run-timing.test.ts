import { expect, it } from "vitest";
import { runTiming, spanText } from "../../web/src/modules/runs/lib/run-timing.ts";

const at = (s: number) => new Date(Date.parse("2026-12-01T02:00:00Z") + s * 1000).toISOString();
let seq = 0;
const event = (s: number, type: string, data: object) => ({ seq: ++seq, runId: "r", type, at: at(s), data }) as never;
const run = (more: object = {}) => ({ createdAt: at(0), startedAt: at(10), finishedAt: at(310), status: "done", ...more });

it("把排队的时间和次数加起来；旧运行只有文字也认得；小助手的排队不算在这次运行上", () => {
  const t = runTiming(run(), [
    event(20, "status", { text: "还在按 API key 的限额排队，已等 10 秒", keyWait: { ms: 10_000, open: true } }),
    event(70, "status", { text: "按 API key 的限额等了 60 秒", keyWait: { ms: 60_000 } }),
    event(80, "tool", {}),
    event(140, "status", { text: "按 API key 的限额等了 45 秒" }),
    event(150, "status", { text: "提供方按每分钟限额拒绝了这次请求（X），15 秒后再发" }),
    event(160, "status", { text: "按 API key 的限额等了 90 秒", keyWait: { ms: 90_000 }, phase: "lookup" }),
    event(170, "status", { text: "上下文压缩过了", compact: "done" }),
  ])!;
  expect(t).toEqual({ ran: 300_000, before: 10_000, queued: 105_000, times: 2, waitingNow: null, refused: 1, compactions: 1 });
});

it("正在排队时接着往上走，动了就不算", () => {
  const open = event(100, "status", { text: "还在排队", keyWait: { ms: 60_000, open: true } });
  const live = run({ finishedAt: null, status: "running" });
  expect(runTiming(live, [open], Date.parse(at(130)))).toMatchObject({ waitingNow: 90_000, queued: 90_000, times: 1, ran: 120_000 });
  expect(runTiming(live, [open, event(110, "tool", {})], Date.parse(at(130)))).toMatchObject({ waitingNow: null, queued: 0 });
  expect(runTiming(run({ startedAt: null }), [])).toBeNull();
});

it("时长写成人话", () => {
  expect([400, 59_000, 150_000, 3 * 3600_000 + 5 * 60_000].map(spanText)).toEqual(["1 秒", "59 秒", "3 分钟", "3 小时 5 分钟"]);
});
