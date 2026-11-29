import { expect, it } from "vitest";
import { advanceMockFlows, applyMockPatch, compileMockSets, emptySetSelection, matchMockInterface, type SetSelection } from "./mock-compile";
import type { MockContent, MockInterface } from "./mock-set";

function content(): MockContent {
  return {
    interfaces: [{
      id: "orders", label: "订单", match: { method: "POST", path: "/orders/:id" },
      variants: ["default", "member", "offline", "review", "custom"].map(id => ({ id, label: id, body: {
        saved: "{{order}}", note: "订单 {{order}}", unknown: "{{missing}}",
      } })),
    }],
    dimensions: [{ id: "account", label: "账号", values: [
      { id: "user", label: "用户", variants: { orders: "member" } },
      { id: "guest", label: "访客", variants: { orders: "default" } },
    ] }],
    switches: [{ id: "error", label: "异常", variants: { orders: "offline" } }],
    flows: [{ id: "submit", label: "提交", initial: "start", states: [
      { id: "start", on: [{ interface: "orders", variant: "member", goto: "done", remember: { order: "$.items[0].id", skip: "$.absent" } }] },
      { id: "done", variants: { orders: "review" } },
    ] }],
    scenes: [{ id: "seller", label: "卖家", dimensions: { account: "user" }, switches: ["error"] }],
  };
}

function compile(selection: Partial<SetSelection> = {}, data = content()) {
  return compileMockSets([{ id: "a", content: data }], { a: { ...emptySetSelection(), ...selection } });
}

it("按场景、维度、开关、流程、临时覆盖选变体，过期覆盖回到当前集的选择", () => {
  const selected = (s: Partial<SetSelection>) => compile(s)[0].variant.id;
  expect(selected({})).toBe("default");
  expect(selected({ scene: "seller" })).toBe("offline");
  const base = { scene: "seller", switches: { error: false } };
  expect(selected(base)).toBe("member");
  expect(selected({ ...base, dimensions: { account: "guest" } })).toBe("default");
  const done = { scene: "seller", flows: { submit: "done" } };
  expect(selected(done)).toBe("review");
  expect(selected({ ...done, overrides: { orders: "custom" } })).toBe("custom");
  expect(selected({ ...done, overrides: { orders: "deleted" } })).toBe("review");
  expect(compile({ ...done, overrides: { orders: { id: "draft", label: "试用", body: false } } })[0].variant.body).toBe(false);
});

it("同层后声明的开关胜出，命中原因随开关和维度选择更新", () => {
  const data = content();
  data.switches.push({ id: "retry", label: "重试", variants: { orders: "review" } });
  const selection = { scene: "seller", switches: { retry: true } };
  expect(compile(selection, data)[0]).toMatchObject({ variant: { id: "review" }, reason: { kind: "switch", id: "retry" } });
  expect(compile({ ...selection, switches: { retry: false } }, data)[0]).toMatchObject({
    variant: { id: "offline" }, reason: { kind: "switch", id: "error" },
  });
  expect(compile({ ...selection, switches: { retry: false, error: false } }, data)[0]).toMatchObject({
    variant: { id: "member" }, reason: { kind: "dimension", id: "account", value: "user" },
  });
});

it("跨集同名接口各取自己的变体，重叠请求按集顺序，窄匹配落空再用前集", () => {
  const a = content(), b = content();
  b.interfaces[0].match.query = { view: "b" };
  b.interfaces.unshift({ id: "empty", label: "未配置变体", match: b.interfaces[0].match, variants: [] });
  const entries = compileMockSets([{ id: "a", content: a }, { id: "b", content: b }], {
    a: { ...emptySetSelection(), overrides: { orders: "custom" } },
  });
  expect(entries.map(e => [e.setId, e.variant.id])).toEqual([["b", "default"], ["a", "custom"]]);
  const req = { url: "https://example.test/orders/1", method: "post" };
  expect(matchMockInterface(entries, req)?.setId).toBe("a");
  expect(matchMockInterface(entries, { ...req, url: req.url + "?view=b" })?.setId).toBe("b");
  expect(matchMockInterface(entries, { ...req, method: "GET" })).toBeUndefined();
  expect(matchMockInterface(entries, { ...req, url: "invalid" })).toBeUndefined();
});

it("路径参数只占一段，主机、查询、GraphQL 操作和 JSON 字段须同时匹配", () => {
  const [entry] = compile();
  const match: MockInterface["match"] = {
    method: "POST", path: "/api.v1/:id", host: "API.Example.Test",
    query: { lang: "中文" }, operationName: "Get",
    body: [{ jsonPath: "$.lines[0]", equals: { a: 1, b: [false, null] } }],
  };
  const url = "https://api.example.test:8080/api.v1/123?lang=en&lang=中文";
  const body = '{"operationName":"Get","lines":[{"b":[false,null],"a":1}]}';
  const found = (address: string, text?: string) =>
    matchMockInterface([{ ...entry, match }], { method: "post", url: address, body: text });
  expect(found(url, body)).toBeDefined();
  for (const address of [url.replace("api.", "sub.api."), url.replace("/api.", "/apiX"),
    url.replace("123", ""), url.replace("123", "12/3"), url.replace("中文", "de")]) {
    expect(found(address, body)).toBeUndefined();
  }
  for (const text of [undefined, "{", body.replace("Get", "get"), body.replace("false", "0")]) {
    expect(found(url, text)).toBeUndefined();
  }
  match.method = "GET";
  delete match.body;
  expect(matchMockInterface([{ ...entry, match }], { method: "GET", url: url + "&operationName=Get" })).toBeDefined();
});

it("合并补丁递归删除字段、整值替换数组，保留原响应和同名 JSON 属性", () => {
  const before = { data: { id: 5, stale: true, items: [1, 2] }, other: "keep" };
  const patch = JSON.parse('{"data":{"stale":null,"items":[]},"__proto__":{"value":7}}');
  const after = applyMockPatch(before, patch);
  expect(after).toEqual(JSON.parse('{"data":{"id":5,"items":[]},"other":"keep","__proto__":{"value":7}}'));
  expect(before.data).toEqual({ id: 5, stale: true, items: [1, 2] });
  expect(applyMockPatch(["before"], { replace: 1, missing: null })).toEqual({ replace: 1 });
  expect(applyMockPatch(before, null)).toBeNull();
});

it("返回指定变体才推进流程，一次响应最多走一步并保留记住的值", () => {
  const data = content();
  data.flows[0].states[1].on = [{ interface: "orders", variant: "member", goto: "start" }];
  const selection = { ...emptySetSelection(), dimensions: { account: "user" }, remembered: { old: true } };
  const [hit] = compile(selection, data);
  expect(advanceMockFlows(data, selection, compile()[0])).toBe(selection);
  const next = advanceMockFlows(data, selection, hit, '{"items":[{"id":52}]}');
  expect(next).toEqual({ ...selection, flows: { submit: "done" }, remembered: { old: true, order: 52 } });
  expect(selection.remembered).toEqual({ old: true });
  const variant = compile(next, data)[0].variant;
  expect(variant).toMatchObject({ id: "review", body: { saved: 52, note: "订单 52", unknown: "{{missing}}" } });
  expect(data.interfaces[0].variants[3].body).toMatchObject({ saved: "{{order}}" });
});

it("只记值时保留流程状态，模板保留布尔、null、数组和对象类型", () => {
  const data = content();
  data.flows[0].states[0].on = [{ interface: "orders", variant: "default", remember: { item: "$" } }];
  data.interfaces[0].variants[0] = { id: "default", label: "补丁", patch: { nested: ["{{item}}"], text: "返回 {{item}}" } };
  const [hit] = compile({}, data);
  for (const value of [false, null, ["text"], { ok: 1 }]) {
    const next = advanceMockFlows(data, emptySetSelection(), hit, JSON.stringify(value));
    expect(next).toEqual({ ...emptySetSelection(), remembered: { item: value } });
    expect(compile(next, data)[0].variant.patch).toEqual({ nested: [value], text: "返回 " + JSON.stringify(value) });
  }
});
