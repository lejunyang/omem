import { expect, test } from "vitest";
import { parseGateObservation, parseGateRequest } from "./bridge-hook.ts";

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
