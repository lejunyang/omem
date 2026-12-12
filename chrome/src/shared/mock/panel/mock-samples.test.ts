import { expect, it } from "vitest";
import { mockAssistFields, mockContentFromSamples, recentMockSamples, sampleFromEvent } from "./mock-samples.ts";
import type { HookBodyPayload } from "../../network/page-hook-protocol.ts";
import { mockContentSchema } from "../mock-set.ts";
import { BODY_LIMIT, OPAQUE, REDACTED } from "../../recording/recording.ts";

const page = "https://shop.example.test/orders";
const event: HookBodyPayload = {
  sessionId: "sampling", at: Date.UTC(2026, 0, 1), type: "Fetch", method: "GET",
  url: "https://api.example.test/orders/42", status: 200, mimeType: "application/json",
  body: '{"order":42}', mocked: false, truncated: false
};
const sample = (patch: Partial<Parameters<typeof sampleFromEvent>[0]> = {}, pageUrl = page) =>
  sampleFromEvent({ ...event, ...patch }, pageUrl)!;

it("缓存前遮盖页面、请求地址和两侧正文，仅携带样本字段", () => {
  const result = sample({
    url: "https://hidden:hidden@api.example.test/orders/42?key=ok&token=hidden#access_token=hidden",
    mimeType: "application/json; extension=hidden", requestBody: "token=hidden&size=3",
    body: '{"rows":[{"password":"hidden"}],"total":1}', sessionId: "hidden"
  }, page + "?code=hidden#/orders?token=hidden");
  expect(JSON.stringify(result)).not.toContain("hidden");
  expect(result).toMatchObject({
    pageUrl: page + "?code=%5BREDACTED%5D#/orders", requestBody: "token=[REDACTED]&size=3",
    responseBody: JSON.stringify({ rows: [{ password: REDACTED }], total: 1 }), contentType: "application/json"
  });
  expect(mockAssistFields([result]).samples).toEqual([{
    method: "GET", url: result.url, status: 200, contentType: "application/json",
    requestBody: result.requestBody, responseBody: result.responseBody, truncated: false
  }]);
});

it("先遮盖再按 32K 截断，保留采集时的标记", () => {
  const long = JSON.stringify({ token: "hidden", data: "x".repeat(BODY_LIMIT) });
  const result = sample({ requestBody: long, body: long });
  expect(result.requestBody).toHaveLength(BODY_LIMIT);
  expect(result.responseBody).toHaveLength(BODY_LIMIT);
  expect(result.responseBody).toContain(REDACTED);
  expect(mockAssistFields([result]).samples[0].truncated).toBe(true);
  expect(sample({ body: '{"token":"hidden', truncated: true })).toMatchObject({
    responseBody: OPAQUE, responseBodyTruncated: true
  });
  const requestOnly = sample({ requestBody: long, body: "false" });
  expect(mockAssistFields([requestOnly]).samples[0].truncated).toBe(true);
  expect(mockContentFromSamples([requestOnly]).interfaces[0].variants[0]).toHaveProperty("body", false);
});

it("归并动态路径和查询，按方法和路径保留最新样本及其主机，按事件时间取最新", () => {
  const later = sample({ url: "https://api.example.test/orders/cdefbeef-1234-4567-abcd-0123456789ab?x=1", at: event.at + 5 });
  const others = [
    sample({ method: "POST" }), sample({ url: "https://other.example.test/orders/42" }),
    sample({ url: "https://api.example.test/orders/search" })
  ];
  const recent = recentMockSamples([later, sample(), ...others]);
  expect(recent).toEqual([later, others[0], others[2]]);
  expect(recent[0].path).toBe("/orders/:id");
});

it("对接口去重后取最近 60 条；脚本和路径线索分别去重、限长、限数", () => {
  const samples = Array.from({ length: 62 }, (_, i) => sample({ url: page + "/endpoint-" + i, at: event.at + i }));
  const scripts = [
    "javascript:void(0)", "https://hidden:hidden@cdn.example.test/app.js?token=hidden#hidden",
    "https://cdn.example.test/app.js", "a".repeat(2050),
    ...Array.from({ length: 70 }, (_, i) => "./scripts/" + i + ".js?x=hidden")
  ];
  const fields = mockAssistFields([...samples, samples[61]], scripts);
  expect(fields.samples).toHaveLength(60);
  expect(fields.samples.at(-1)?.url).toBe(samples[2].url);
  expect(fields.clues.scripts).toHaveLength(60);
  expect(fields.clues.scripts.slice(0, 2)).toEqual(["https://cdn.example.test/app.js", "https://shop.example.test/scripts/0.js"]);
  expect(fields.clues.apiPaths).toEqual(samples.slice(2).reverse().map(s => s.path));
  expect(JSON.stringify(fields)).not.toContain("hidden");
});

it("场景绑定每个接口的真实变体，保留采样来源、HTTP 状态和遮盖后的正文", () => {
  const result = sample({ status: 404, body: '{"message":"missing"}' });
  const content = mockContentFromSamples([result, sample({ method: "POST", at: event.at - 500 })]);
  expect(mockContentSchema.parse(content)).toEqual(content);
  const scene = content.scenes[0];
  const toggle = content.switches.find(s => scene.switches?.includes(s.id))!;
  expect(scene).toMatchObject({ entryUrl: page, from: { kind: "sample", at: new Date(event.at).toISOString(), pageUrl: page } });
  expect(content.interfaces).toHaveLength(2);
  for (const api of content.interfaces) {
    expect(api.variants).toHaveLength(1);
    expect(api.variants[0]).toMatchObject({ id: toggle.variants[api.id], label: "真实", from: api.from });
  }
  expect(content.interfaces[0]).toMatchObject({
    match: { host: result.host, method: "GET", path: "/orders/:id" }, from: scene.from,
    variants: [{ status: 404, body: { message: "missing" }, headers: { "content-type": "application/json" } }]
  });
});

it("不把截断和不透明正文当作可播放响应，已 Mock 的事件不进真实样本", () => {
  for (const material of [sample({ truncated: true }), sample({ body: "private note" })]) {
    const variant = mockContentFromSamples([material]).interfaces[0].variants[0];
    expect(variant.passthrough).toBe(true);
    expect(variant).not.toHaveProperty("body");
  }
  expect(sampleFromEvent({ ...event, mocked: true }, page)).toBeNull();
  expect(sampleFromEvent(event, "about:blank")).toBeNull();
  expect(sampleFromEvent({ ...event, url: "data:text/plain,hello" }, page)).toBeNull();
  expect(mockContentFromSamples([]).scenes).toEqual([]);
});

it("60 个大响应仍符合整份内容的容量，优先保留最近的正文", () => {
  const longPage = page + "?q=" + "x".repeat(1800);
  const samples = Array.from({ length: 60 }, (_, i) => sample({
    at: event.at + i, url: page + "/endpoint-" + i, body: JSON.stringify({ text: "x".repeat(32750) })
  }, longPage));
  const content = mockContentFromSamples(samples);
  expect(mockContentSchema.safeParse(content).success).toBe(true);
  expect(JSON.stringify(content).length).toBeLessThanOrEqual(2 * 1024 * 1024);
  expect(content.interfaces).toHaveLength(60);
  expect(content.interfaces[0].variants[0]).toHaveProperty("body");
  expect(content.interfaces.at(-1)?.variants[0].passthrough).toBe(true);
});
