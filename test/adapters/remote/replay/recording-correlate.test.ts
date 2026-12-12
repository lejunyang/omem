import { expect, it } from "vitest";
import { correlate, type RecordedStep } from "../../../../src/adapters/remote/recording/correlate.ts";

const site = "https://example.test";
const page_id = "tab-7";
const step = (id: number, at_ms: number, action: RecordedStep["action"], kind = "action", page = page_id) =>
  ({ id, at_ms, action, kind, page_id: page });
const request = (id: string, started_ms: number, step_id: number, url: string, body?: string) => ({
  id, started_ms, step_id, page_id, type: "Fetch", duration_ms: 100,
  request: { method: "GET", url: site + url }, response: { status: 200 }, body,
});

it("只把同页步骤后 2.5 秒内的非噪音请求算作引起的请求", () => {
  const steps = [step(0, 800, {}, "baseline"), step(1, 1000, { kind: "click", label: "查询订单" })];
  const requests = [
    request("on-time", 3500, 1, "/on-time"),
    request("late", 3501, 1, "/late"),
    request("too-early", 999, 1, "/early"),
    request("baseline", 900, 0, "/baseline"),
    { ...request("other-tab", 1200, 1, "/other"), page_id: "tab-8" },
    { ...request("script", 1200, 1, "/bundle.js", '{"message":"当前状态"}'), type: "Script" },
  ];
  const result = correlate([...steps, step(2, 1500, { label: "当前状态" }, "mark")], requests);
  expect(result.requests.filter(r => r.causedBy !== undefined)).toEqual([
    expect.objectContaining({ requestId: "on-time", causedBy: 1 }),
  ]);
  expect(result.requests.map(r => r.requestId)).toContain("late");
  expect(result.requests.map(r => r.requestId)).not.toContain("script");
  expect(result.pageContent).toEqual([]);
});

it("给页面标记和点击找到同页已收到的嵌套字段", () => {
  const steps = [
    step(1, 2000, { kind: "mark", label: "已发货" }, "mark"),
    step(2, 2100, { kind: "click", text: "同城配送", label: "同城配送" }),
  ];
  const requests = [
    request("orders", 1500, 0, "/orders", '{"data":{"list":[{"status":"已发货","delivery":"同城配送"}]}}'),
    request("pending", 1990, 0, "/pending", '{"status":"已发货","delivery":"同城配送"}'),
    request("no-end", 1500, 0, "/no-end", '{"status":"已发货"}'),
    { ...request("other-tab", 1500, 0, "/other", '{"status":"已发货","delivery":"同城配送"}'), page_id: "tab-8" },
  ];
  const result = correlate(steps, requests.map(r => r.id === "no-end" ? { ...r, duration_ms: undefined } : r));
  expect(result.pageContent).toEqual([
    { stepId: 1, element: "label", sources: [{ kind: "response", requestId: "orders", path: "data.list[0].status" }], ambiguous: false },
    { stepId: 2, element: "text", sources: [
      { kind: "response", requestId: "orders", path: "data.list[0].delivery" },
      { kind: "response", requestId: "pending", path: "delivery" },
    ], ambiguous: true },
  ]);
});

it("给查询、路径和 JSON 字段匹配来源，按请求发起时的页面地址", () => {
  const steps = [
    step(0, 100, { url: site + "/orders?shop=shop-175" }, "baseline", "tab"),
    step(1, 200, { kind: "input", value: "pilot-308" }),
    step(2, 500, { kind: "click", label: "打开订单" }),
    step(3, 800, { kind: "navigate", url: site + "/orders?shop=shop-999" }),
  ];
  const prior = request("list", 300, 1, "/list", '{"data":{"id":8812}}');
  const detail = {
    ...request("detail", 650, 2, "/orders/8812?shop=shop-175"),
    request: { method: "POST", url: site + "/orders/8812?shop=shop-175", postData: '{"form":{"owner":"pilot-308"}}' },
  };
  const result = correlate(steps, [detail, prior, request("after", 900, 3, "/after?shop=shop-175")]);
  expect(result.requests).toContainEqual({
    requestId: "detail", causedBy: 2, allParametersMatched: true, parameters: [
      { part: "query", path: "shop", sources: [{ kind: "address", stepId: 0, parameter: "shop" }], ambiguous: false },
      { part: "path", path: "2", sources: [{ kind: "response", requestId: "list", path: "data.id" }], ambiguous: false },
      { part: "body", path: "form.owner", sources: [{ kind: "input", stepId: 1 }], ambiguous: false },
    ],
  });
  expect(result.requests.find(r => r.requestId === "after")?.parameters).toEqual([]);
});

it("参数可以来自另一标签页的输入或响应，页面地址和页面文字仍按标签页找", () => {
  const steps = [
    step(1, 200, { kind: "input", value: "order-8812", url: site + "/orders?shop=shop-175" }),
    step(2, 500, { text: "已确认" }, "mark", "tab-8"),
  ];
  const result = correlate(steps, [
    request("data", 300, 1, "/data", '{"data":{"id":8812,"status":"已确认"}}'),
    { ...request("details", 650, 2, "/details/8812?order=order-8812&shop=shop-175"), page_id: "tab-8" },
  ]);
  expect(result.pageContent).toEqual([]);
  expect(result.requests[1]).toMatchObject({ requestId: "details", allParametersMatched: false, parameters: [
    { part: "query", path: "order", sources: [{ kind: "input", stepId: 1 }] },
    { part: "path", path: "2", sources: [{ kind: "response", requestId: "data", path: "data.id" }] },
  ] });
});

it("短值、布尔、遮盖、受保护输入和不完整响应都不匹配", () => {
  const steps = [
    step(1, 200, { kind: "input", value: "protected-value", protected: true }),
    ...["ab", "1.0", "[REDACTED]", "[REDACTED OPAQUE BODY]", "shared-label"].map((label, i) => step(i + 2, 500, { label }, "mark")),
  ];
  const regular = request("regular", 250, 1, "/regular", '{"short":"ab","one":1,"oneText":"1.0","flag":true,"redacted":"[REDACTED]","opaque":"[REDACTED OPAQUE BODY]"}');
  const body = '{"label":"shared-label"}';
  const read = request("read", 700, 1, "/read?a=ab&n=1.0&v=true&secret=%5BREDACTED%5D&protected=protected-value");
  const result = correlate(steps, [
    regular,
    { ...request("truncated", 250, 1, "/truncated", body), body_truncated: true },
    { ...request("extension-truncated", 250, 1, "/extension-truncated", body), responseBodyTruncated: true },
    { ...request("encoded", 250, 1, "/encoded", body), body_base64: true },
    request("not-json", 250, 1, "/not-json", "shared-label"),
    read,
  ]);
  expect(result.pageContent).toEqual([]);
  expect(result.requests.find(r => r.requestId === "read")).toMatchObject({ parameters: [], allParametersMatched: false });
  expect(result.coverage.responsesScanned).toBe(1);
});

it("同一个值的多个来源跨输入、响应和地址合并，最多保留三个", () => {
  const steps = [
    step(0, 100, { url: site + "/orders?shop=8812" }, "baseline"),
    step(1, 200, { kind: "input", value: "8812" }),
    step(2, 300, { kind: "input", value: 8812 }),
    step(3, 800, { note: "8812" }, "mark"),
  ];
  const result = correlate(steps, [
    request("a", 500, 2, "/a", '{"id":8812,"parent":"8812","data":[8812,8812]}'),
    request("b", 700, 2, "/b?order=8812"),
  ]);
  expect(result.requests.find(r => r.requestId === "b")).toMatchObject({ allParametersMatched: false, parameters: [
    { part: "query", path: "order", ambiguous: true, sources: [
      { kind: "input", stepId: 1 }, { kind: "response" }, { kind: "address", stepId: 0 },
    ] },
  ] });
  expect(result.pageContent[0]).toMatchObject({ stepId: 3, element: "note", ambiguous: true });
  expect(result.pageContent[0].sources).toHaveLength(3);
});

it("兼容 aad 的元素名、实际完成时间和合并后的输入时间", () => {
  const aadPage = "PAGE1";
  const steps = [
    step(1, 100, { kind: "input", name: "订单号", at_ms: 600, value: "000274" }, "action", aadPage),
    step(2, 430, { kind: "click", control: { name: "待确认" } }, "action", aadPage),
    step(3, 750, { kind: "click", name: "待确认" }, "action", aadPage),
  ];
  const aad = (id: string, started: number, stepId: number, url: string, body?: string) =>
    ({ ...request(id, started, stepId, url, body), page_id: aadPage, finished_ms: started + 100, duration_ms: undefined });
  const result = correlate(steps, [
    aad("data", 280, 1, "/data", '{"data":{"status":"待确认"}}'),
    aad("while-typing", 450, 2, "/lookup?order=000274"),
    aad("after-typing", 800, 3, "/lookup?order=000274"),
  ]);
  expect(result.pageContent).toEqual([2, 3].map(stepId => ({
    stepId, element: "name", sources: [{ kind: "response", requestId: "data", path: "data.status" }], ambiguous: false,
  })));
  expect(result.requests.find(r => r.requestId === "while-typing")?.parameters).toEqual([]);
  expect(result.requests.find(r => r.requestId === "after-typing")?.parameters[0].sources).toEqual([{ kind: "input", stepId: 1 }]);
});

it("在深度和请求参数达到上限时报告实际扫描量", () => {
  const json = '{"visible":"已发货","deep":' + "[".repeat(20) + '0' + "]".repeat(20) + ',"ignored":"已取消"}';
  const url = "/wide?" + Array.from({ length: 150 }, (_, i) => `q${i}=8812`).join("&");
  const result = correlate([
    step(1, 400, { text: "已发货", label: "已取消" }, "mark"),
  ], [
    request("deep", 200, 0, "/deep", json), request("wide", 500, 1, url),
  ]);
  expect(result.pageContent.map(x => x.element)).toEqual(["text"]);
  expect(result.coverage.limitedResponses).toEqual([{ requestId: "deep", fields: 1 }]);
  expect(result.coverage).toMatchObject({ limitedRequests: 1, parametersScanned: 129 });
});

it("3000 个约 30 KiB 的响应在几秒内完成，记录单体和全段扫描上限", () => {
  const requests = Array.from({ length: 3000 }, (_, i) => {
    const body = JSON.stringify({ data: Array.from({ length: 750 }, (_, j) => ({ id: i * 1000 + j, text: "x".repeat(20) })) });
    return request(`req-${i}`, i + 1, 0, "/orders/" + (1000 + i), body);
  });
  expect(requests[0].body!.length).toBeGreaterThan(29 * 1024);
  expect(requests[2999].body!.length).toBeLessThan(34 * 1024);
  const start = performance.now();
  const result = correlate([step(1, 1000, { label: "xxxxxxxxxxxxxxxxxxxx" }, "mark")], requests);
  const elapsed = performance.now() - start;
  expect(elapsed).toBeLessThan(4000);
  expect(result.coverage.responsesScanned + result.coverage.responsesSkipped).toBe(3000);
  expect(result.coverage.responsesSkipped).toBeGreaterThan(0);
  expect(result.coverage.limitedResponses[0]).toEqual({ requestId: "req-0", fields: 340 });
  expect(result.pageContent[0]?.ambiguous).toBe(true);
  console.info(`录制对应关系规模测试：${elapsed.toFixed(0)} ms，扫了 ${result.coverage.responseFields} 个字段，跳过 ${result.coverage.responsesSkipped} 个响应`);
});
