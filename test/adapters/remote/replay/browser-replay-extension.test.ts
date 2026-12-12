import { expect, it } from "vitest";
import { replayResultSchema, normalizeReplayResult } from "../../../../src/adapters/remote/browser/browser-replay.ts";
import type { BrowserTask } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import { interruptedReplay, limitReplayResult, replayFailure, replayProgress, replayTaskFields } from "../../../../chrome/src/shared/bridge/bridge-replay.ts";
import { ActuatorError } from "../../../../chrome/src/shared/actuator/actuator.ts";
import type { BridgeTaskState } from "../../../../chrome/src/shared/bridge/bridge-messages.ts";

const task: BrowserTask = { taskId: "task", runId: "run", kind: "replay", skill: "order-save", expiresAt: 1000,
  args: { origin: "https://example.test", site: "example.test", from: "save", startStep: 2, totalSteps: 3,
    steps: [{ id: "save", action: "click", value: "不回显", locator: { css: "#save" } }, { id: "read", action: "extract" }] } };
const state = (): BridgeTaskState => ({ taskId: "task", runId: "run", kind: "replay", phase: "running", index: 0, results: [], ...replayTaskFields(task) });
it.each(["missing", "ambiguous", "expectation", "page_error", "login", "pending", "timeout", "site", "cancelled"])("扩展的 %s 现场满足宿主约定", reason => {
  const s = state(); s.actionDone = reason === "expectation";
  const result = replayFailure(s, new ActuatorError(reason, "已停下", reason === "ambiguous" ? [{ role: "button", name: "保存", text: "保存", css: "#one" }] : []), "项目 A");
  expect(replayResultSchema.safeParse(result.result).success).toBe(true);
  const normalized = normalizeReplayResult(task, result);
  expect(normalized.result).toMatchObject({ skill: task.skill, stoppedAt: "save", stepNumber: 2 });
  expect((normalized.result?.step as Record<string, unknown>).value).toBeUndefined();
});
it("扩展 pending 进度与 worker 中断结果都通过宿主的连续前缀核对", () => {
  const s = state(); s.index = 1; s.results = [{ id: "save", ok: true, actionDone: true }];
  expect(() => normalizeReplayResult(task, { ok: false, result: { ...replayProgress(s, "项目 A"), reason: "pending" } })).not.toThrow();
  expect(() => normalizeReplayResult(task, interruptedReplay(s))).not.toThrow();
  s.index = 0; s.actionDone = true;
  expect(normalizeReplayResult(task, interruptedReplay(s)).result).toMatchObject({ stoppedAt: "read", steps: [
    { id: "save", ok: true, actionDone: true }, { id: "read", ok: false, actionDone: false }
  ] });
  s.results.push({ id: "read", ok: true, actionDone: true });
  expect(() => normalizeReplayResult(task, interruptedReplay(s))).not.toThrow();
});
it("超大提取结果仍能逐步交给宿主核对", () => {
  const result = limitReplayResult({ ok: true, result: { steps: [
    { id: "save", ok: true, actionDone: true, data: { text: "字".repeat(100_000) } }, { id: "read", ok: true, actionDone: true, data: null }
  ] } });
  expect(normalizeReplayResult(task, result).result?.steps).toHaveLength(2);
});
it("200 个长步骤 id 和需转义的提取值在宿主归一化后仍低于结构预算", () => {
  const steps = Array.from({ length: 200 }, (_, i) => ({ id: "字".repeat(120) + i, action: "extract" }));
  const packet = { ...task, args: { ...task.args, steps, startStep: 1, totalSteps: 200, from: steps[0].id } };
  const result = limitReplayResult({ ok: true, result: { steps: steps.map(s => ({ id: s.id, ok: true, actionDone: true, data: "\\\"".repeat(3000) })) } });
  const normalized = normalizeReplayResult(packet, result);
  expect(normalized.result?.steps).toHaveLength(200);
  expect(Buffer.byteLength(JSON.stringify(normalized.result))).toBeLessThan(200_000);
});
