import { expect, test } from "vitest";
import { parseGateCompletion, parseGateObservation, parseGateRequest, parseGateSending } from "./bridge-hook.ts";

test("页面请求只收固定有界材料，页面不能指定运行、任务或执行脚本", () => {
  const request = { id: "one", epoch: "lease", method: "POST", url: "https://example.test/api", body: '{"value":1}' };
  expect(parseGateRequest(JSON.stringify({ ...request, taskId: "forged", runId: "forged", script: "fetch('/other')" }))).toEqual(request);
  for (const patch of [{ url: "file:///private" }, { body: "x".repeat(65537) }, { method: "TRACE" }, { contentType: {} }, { id: [] }])
    expect(parseGateRequest(JSON.stringify({ ...request, ...patch }))).toBeNull();
  expect(parseGateRequest({ ...request })).toBeNull();
  expect(parseGateRequest("not-json")).toBeNull();
});
test("页面响应观察仅作为状态码预期材料，丢掉其他属性", () => {
  const input = { method: "POST", url: "https://example.test/api", status: 201, at: 1 };
  expect(parseGateObservation(JSON.stringify({ ...input, action: "click" }))).toEqual(input);
  expect(parseGateObservation(JSON.stringify({ ...input, status: 900 }))).toBeNull();
  expect(parseGateObservation(JSON.stringify({ ...input, at: "now" }))).toBeNull();
});

test("完成事件只含原请求范围和有界结果，坏形状不结束请求", () => {
  const value = { id: "request", epoch: "task", ok: false, error: "网络失败" };
  expect(parseGateCompletion(JSON.stringify({ ...value, taskId: "forged", action: "click" }))).toEqual(value);
  for (const patch of [{ id: [] }, { ok: "yes" }, { error: "x".repeat(2001) }])
    expect(parseGateCompletion(JSON.stringify({ ...value, ...patch }))).toBeNull();
  expect(parseGateCompletion("not-json")).toBeNull();
});

test("发送入口只收原请求编号与范围，丢弃页面指定的目标", () => {
  expect(parseGateSending(JSON.stringify({ id: "one", epoch: "task", url: "https://other.test", action: "send" }))).toEqual({ id: "one", epoch: "task" });
  for (const raw of [null, "not-json", JSON.stringify({ id: [], epoch: "task" }), JSON.stringify({ id: "x".repeat(129), epoch: "task" })]) expect(parseGateSending(raw)).toBeNull();
});
