import { expect, test } from "vitest";
import { interruptedReplay, limitReplayResult, replayFailure, replayProgress, replayTaskFields } from "./bridge-replay.ts";
import { ActuatorError } from "../actuator/actuator.ts";
import type { BridgeTaskState } from "./bridge-messages.ts";
import type { BrowserTask } from "./bridge-protocol.ts";

function task(): BrowserTask {
  return { kind: "replay", taskId: "task", runId: "run", skill: "order-save", expiresAt: 1000, args: {
    origin: "https://example.test", site: "example.test", from: "save", startStep: 2, totalSteps: 3,
    steps: [{ id: "save", action: "click", locator: { css: "#save" } }, { id: "read", action: "extract", extract: { text: "#result" } }]
  } };
}
function state(): BridgeTaskState {
  return { taskId: "task", runId: "run", kind: "replay", phase: "running", index: 0, results: [], ...replayTaskFields(task()) };
}
test("解析宿主给出的后半段步骤，从 from 开始，技能只取任务顶层", () => {
  const packet = task(); packet.args.skill = "page-forged";
  expect(replayTaskFields(packet)).toMatchObject({ skill: "order-save", startStep: 2, totalSteps: 3, steps: packet.args.steps });
  for (const args of [{ from: "gone" }, { startStep: 0 }, { totalSteps: 200 }, { steps: [] }, { steps: [{ id: "save", action: "click" }, { id: "save", action: "click" }] }])
    expect(() => replayTaskFields({ ...task(), args: { ...task().args, ...args } })).toThrow("格式不对");
  expect(() => replayTaskFields({ ...task(), skill: undefined })).toThrow("格式不对");
});
test.each(["missing", "ambiguous", "expectation", "page_error", "login", "pending", "timeout", "site", "cancelled"])("停下原因 %s 带协议现场和动作状态", reason => {
  const s = state(); s.actionDone = reason === "expectation";
  const output = replayFailure(s, new ActuatorError(reason, "已停下", reason === "ambiguous" ? [{ role: "button", name: "保存", text: "保存", css: "#one" }] : []), "token=hidden 项目 A");
  expect(output).toMatchObject({ ok: false, result: { stoppedAt: "save", reason: ["site", "cancelled"].includes(reason) ? "page_error" : reason,
    text: "token=[REDACTED] 项目 A", steps: [{ id: "save", ok: false, actionDone: reason === "expectation" }] } });
  expect(s.scene).toMatchObject({ stepNumber: 2, step: { id: "save", action: "click" } });
  if (reason === "ambiguous") expect(output.result?.candidates).toEqual([{ locator: { role: "button", name: "保存", text: "保存", css: "#one" }, description: "保存" }]);
});
test("审批进度保留连续成功前缀，当前动作尚未核对时只报失败行", () => {
  const s = state(); s.index = 1; s.results = [{ id: "save", ok: true, actionDone: true }];
  expect(replayProgress(s, "x".repeat(8000))).toMatchObject({ stoppedAt: "read", text: "x".repeat(4000), steps: [
    { id: "save", ok: true, actionDone: true }, { id: "read", ok: false, actionDone: false }
  ] });
});
test("worker 在步骤中或最后一步的收尾期中断，保留可交回的前缀并说明步号", () => {
  const s = state(); s.index = 1; s.results = [{ id: "save", ok: true, actionDone: true }];
  const interrupted = interruptedReplay(s);
  expect(interrupted.error).toContain("第 2 步之后中断");
  expect(interrupted.result?.steps).toEqual([{ id: "save", ok: true, actionDone: true }, { id: "read", ok: false, actionDone: false }]);
  expect(s.scene?.interruptedAfter).toBe(2);
  s.results.push({ id: "read", ok: true, actionDone: true });
  expect(interruptedReplay(s)).toMatchObject({ result: { stoppedAt: "read", steps: [{ id: "save", ok: true, actionDone: true }, { id: "read", ok: false, actionDone: true }] } });
  expect(s.scene?.interruptedAfter).toBe(3);
});
test("成功账本已保存但下一步下标未保存时，恢复从下一步交回，不降级已完成步骤", () => {
  const s = state(); s.results = [{ id: "save", ok: true, actionDone: true }]; s.actionDone = true;
  expect(interruptedReplay(s)).toMatchObject({ result: { stoppedAt: "read", steps: [
    { id: "save", ok: true, actionDone: true }, { id: "read", ok: false, actionDone: false }
  ] } });
  expect(s.scene?.interruptedAfter).toBe(2); expect(s.index).toBe(1);
});
test("大提取结果逐行压缩，200 步账本不丢，正文和候选先遮盖", () => {
  const result = limitReplayResult({ ok: true, result: { steps: Array.from({ length: 200 }, (_, i) => ({ id: String(i), ok: true, actionDone: true,
    data: { text: "字".repeat(3000), token: "hidden" } })) } });
  expect(result.result?.steps).toHaveLength(200);
  expect(result.result?.jsonPrefix).toBeUndefined();
  expect(result.truncated).toContain("steps.data");
  expect(JSON.stringify(result)).not.toContain("hidden");
});
test("长中文步骤 id、需转义的提取值和候选同时达到上限时，结构预算仍保留全部账本", () => {
  const result = limitReplayResult({ ok: false, result: {
    steps: Array.from({ length: 200 }, (_, i) => ({ id: "字".repeat(120) + i, ok: true, actionDone: true, data: "\\\"".repeat(3000) })),
    candidates: Array.from({ length: 20 }, () => ({ locator: { css: "字".repeat(2000) }, description: "字".repeat(500) })), text: "现场"
  } });
  expect(result.result?.steps).toHaveLength(200); expect(result.result?.jsonPrefix).toBeUndefined();
  expect((result.result?.candidates as unknown[]).length).toBeGreaterThan(0);
  expect(result.truncated).toEqual(expect.arrayContaining(["steps.data", "candidates"]));
});
