import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { listResults, openResult, readResult, resultFile, type Line } from "../../../../src/loops/improve/worlds/results.ts";

const evals = () => mkdtempSync(join(tmpdir(), "omem-results-"));
const about = { kind: "wiki", title: "从头写", world: "w1", at: "2026-03-02T00:00:00.000Z", setups: ["现在", "新的"] } as const;

it("is there from the start, with the replays so far and how each ended", () => {
  const dir = evals(), result = openResult(dir, { ...about, setups: [...about.setups] });
  const first = result.replay("写", "现在", 1);
  result.replay("写", "新的", 1);
  mkdirSync(first, { recursive: true });
  writeFileSync(join(first, "result.json"), JSON.stringify({ status: "failed", error: "没有模型", ms: 5 }));
  expect(readResult(dir, result.id)).toMatchObject({ finishedAt: null, error: null, lines: [], replays: [
    { dir: "replays/001", what: "写", setup: "现在", run: 1, status: "failed", error: "没有模型", ms: 5 }, { dir: "replays/002", setup: "新的", status: null, ms: null }] });

  const lines: Line[] = [{ key: "asked", label: "答对", group: "主分", unit: "share", better: "more", setups: [{ mean: 0.5, low: 0.5, high: 0.5, runs: 1 }, null], compared: [null] }];
  result.finish({ lines, report: { every: "answer" }, markdown: "# 报告\n" });
  expect(readResult(dir, result.id)).toMatchObject({ lines, notes: [], finishedAt: expect.any(String) });
  openResult(dir, { ...about, setups: [] }).fail(new Error("断了"));
  expect(new Set(listResults(dir).map(r => r.error))).toEqual(new Set(["断了", null]));
});

it("gives a file of its own and nothing beside it", () => {
  const dir = evals(), { id, finish } = openResult(dir, { ...about, setups: [] });
  finish({ lines: [], report: {}, markdown: "# 报告\n" });
  writeFileSync(join(dir, "results", "secret.txt"), "别的");
  expect(resultFile(dir, id, "report.md")).toBe(join(dir, "results", id, "report.md"));
  expect(["../secret.txt", `../${id}`, "", ".", "nothing.md", join(dir, "results", "secret.txt")].map(p => resultFile(dir, id, p))).toEqual(Array(6).fill(null));
  expect(() => readResult(dir, "../x")).toThrow("id 不对");
  expect(listResults(join(dir, "nowhere"))).toEqual([]);
});

it("says when it really ran, with the clock set to the library's time", () => {
  const dir = evals(), before = new Date().toISOString();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(about.at) });
  try { openResult(dir, { ...about, setups: [] }).finish({ lines: [], report: {}, markdown: "" }); } finally { vi.useRealTimers(); }
  const [r] = listResults(dir);
  expect([r.startedAt >= before.slice(0, 16), r.finishedAt! >= r.startedAt, r.at]).toEqual([true, true, about.at]);
});
