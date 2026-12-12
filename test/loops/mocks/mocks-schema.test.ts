import { readFileSync } from "node:fs";
import { z } from "zod";
import { expect, it } from "vitest";
import { mockContentSchema, type MockContent } from "../../../src/loops/mocks/schema.ts";

function example(): MockContent {
  return {
    interfaces: [
      {
        id: "orders", label: "订单", match: { method: "GET", path: "/api/orders/:id", host: "example.com", query: { detail: "1" } },
        from: { kind: "repo-mock", repo: "shop", path: "mocks/orders.json", commit: "ad5b128" },
        variants: [
          { id: "ok", label: "有订单", status: 200, headers: { "content-type": "application/json" }, body: [{ id: 1 }],
            from: { kind: "sample", at: "2026-01-01T10:00:00Z", pageUrl: "https://example.com/orders" } },
          { id: "review", label: "审核中", passthrough: true, patch: { status: "review", old: null }, delayMs: 300 },
          { id: "offline", label: "断网", fail: true },
        ],
      },
      {
        id: "save", label: "保存", match: { method: "POST", path: "/graphql", operationName: "SaveOrder", body: [{ jsonPath: "$.order.id", equals: 1 }] },
        variants: [{ id: "ok", label: "成功", passthrough: true }, { id: "slow", label: "慢", script: "return response;" }],
      },
    ],
    dimensions: [{ id: "account", label: "账号", values: [
      { id: "seller", label: "商家", variants: { orders: "ok" }, from: { kind: "code", ref: "src:source1#L5-L7" } },
    ] }],
    switches: [{ id: "error", label: "读取失败", variants: { orders: "offline" } }],
    flows: [{ id: "submit", label: "提交", initial: "start", states: [
      { id: "start", on: [{ interface: "save", variant: "ok", goto: "done", remember: { order: "$.order.id" } }] },
      { id: "done", variants: { orders: "review" } },
    ] }],
    scenes: [{ id: "shop", label: "商家列表", dimensions: { account: "seller" }, switches: ["error"],
      entryUrl: "/orders", description: "验证读取失败", loginProfile: "seller", from: { kind: "manual" } }],
  };
}

function expectIssue(input: unknown, path: (string | number)[]) {
  const result = mockContentSchema.safeParse(input);
  expect(result.success).toBe(false);
  if (!result.success) expect(result.error.issues.map(issue => issue.path)).toContainEqual(path);
}

it("完整内容可往返，空集也可保存", () => {
  expect(mockContentSchema.parse(example())).toEqual(example());
  const empty = { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] };
  expect(mockContentSchema.parse(empty)).toEqual(empty);
  for (const key of Object.keys(empty)) {
    expectIssue(Object.fromEntries(Object.entries(empty).filter(([name]) => name !== key)), [key]);
  }
});

it("共享文件与宿主使用的 Zod 模型同步", () => {
  const file = new URL("../../../skills/omem/references/mock-content.schema.json", import.meta.url);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(z.toJSONSchema(mockContentSchema, { reused: "ref" }));
});

it.each([false, true])("流程状态 label 和维度取值 loginProfile 可选，旧内容仍合法：带字段=%s", included => {
  const content = example();
  if (included) {
    content.flows[0].states[0].label = "待提交";
    content.dimensions[0].values[0].loginProfile = "seller-login";
  }
  expect(mockContentSchema.parse(content)).toEqual(content);
});

it.each(["", "文".repeat(201)])("新增可选字段沿用名字的 1–200 字符范围：%s", value => {
  const state = example();
  state.flows[0].states[0].label = value;
  expectIssue(state, ["flows", 0, "states", 0, "label"]);
  const dimension = example();
  dimension.dimensions[0].values[0].loginProfile = value;
  expectIssue(dimension, ["dimensions", 0, "values", 0, "loginProfile"]);
});

const badReferences: [string, (v: MockContent) => void, (string | number)[]][] = [
  ["取值用了不存在的接口", v => { v.dimensions[0].values[0].variants = { missing: "ok" }; }, ["dimensions", 0, "values", 0, "variants", "missing"]],
  ["开关用了别的接口的变体", v => { v.switches[0].variants = { save: "offline" }; }, ["switches", 0, "variants", "save"]],
  ["流程初始状态不存在", v => { v.flows[0].initial = "missing"; }, ["flows", 0, "initial"]],
  ["状态用了不存在的变体", v => { v.flows[0].states[1].variants = { save: "offline" }; }, ["flows", 0, "states", 1, "variants", "save"]],
  ["触发接口不存在", v => { v.flows[0].states[0].on![0].interface = "missing"; }, ["flows", 0, "states", 0, "on", 0, "interface"]],
  ["触发变体归属其他接口", v => { v.flows[0].states[0].on![0].variant = "review"; }, ["flows", 0, "states", 0, "on", 0, "variant"]],
  ["跳转只能引用本流程状态", v => {
    v.flows.push({ id: "other", label: "其他", initial: "end", states: [{ id: "end" }] });
    v.flows[0].states[0].on![0].goto = "end";
  }, ["flows", 0, "states", 0, "on", 0, "goto"]],
  ["场景维度不存在", v => { v.scenes[0].dimensions = { missing: "seller" }; }, ["scenes", 0, "dimensions", "missing"]],
  ["场景取值归属其他维度", v => {
    v.dimensions.push({ id: "other", label: "其他", values: [{ id: "buyer", label: "买家", variants: {} }] });
    v.scenes[0].dimensions = { account: "buyer" };
  }, ["scenes", 0, "dimensions", "account"]],
  ["场景开关不存在", v => { v.scenes[0].switches = ["missing"]; }, ["scenes", 0, "switches", 0]],
  ["重复选择开关", v => { v.scenes[0].switches = ["error", "error"]; }, ["scenes", 0, "switches", 1]],
];
it.each(badReferences)("%s", (_name, change, path) => {
  const content = example();
  change(content);
  expectIssue(content, path);
});

it("每个实体列表都在重复 id 处报错", () => {
  for (const key of ["interfaces", "dimensions", "switches", "flows", "scenes"] as const) {
    const content = example();
    expectIssue({ ...content, [key]: [content[key][0], content[key][0]] }, [key, 1, "id"]);
  }
  const content = example();
  content.interfaces[0].variants[1].id = "ok";
  content.flows[0].states[1].id = "start";
  content.dimensions[0].values.push(content.dimensions[0].values[0]);
  expectIssue(content, ["interfaces", 0, "variants", 1, "id"]);
  expectIssue(content, ["flows", 0, "states", 1, "id"]);
  expectIssue(content, ["dimensions", 0, "values", 1, "id"]);
});

it("拒绝非法 id、超长字段、错误的来源和匹配条件", () => {
  const content = example();
  content.scenes[0].id = "two words";
  content.scenes[0].label = "a".repeat(201);
  content.interfaces[0].from = { kind: "code", ref: "src:example#L30-L2" };
  content.interfaces[1].match.body![0].jsonPath = "invalid";
  content.interfaces[0].variants[0].status = 600;
  for (const path of [
    ["scenes", 0, "id"], ["scenes", 0, "label"], ["interfaces", 0, "from", "ref"],
    ["interfaces", 1, "match", "body", 0, "jsonPath"], ["interfaces", 0, "variants", 0, "status"],
  ]) expectIssue(content, path);
});

it.each(["order", "//elsewhere.example", "/\\elsewhere.example", "file:///orders", "https://", "http://example.com:99999"])("拒绝入口地址 %s", url => {
  const content = example();
  content.scenes[0].entryUrl = url;
  expectIssue(content, ["scenes", 0, "entryUrl"]);
});

it.each(["/", "/orders?display=list", "https://example.com/orders", "http://localhost:3000"])("允许入口地址 %s", url => {
  const content = example();
  content.scenes[0].entryUrl = url;
  expect(mockContentSchema.safeParse(content).success).toBe(true);
});

it("同一变体不能同时替换和修补响应", () => {
  const content = example();
  content.interfaces[0].variants[0].patch = { id: 2 };
  expectIssue(content, ["interfaces", 0, "variants", 0, "patch"]);
});

it("单个响应体和补丁均限 256K，结构化 JSON 按序列化长度校验", () => {
  const content = example();
  const limit = 256 * 1024;
  content.interfaces[0].variants[0].body = "甲".repeat(limit);
  expect(mockContentSchema.safeParse(content).success).toBe(true);
  content.interfaces[0].variants[0].body += "乙";
  content.interfaces[0].variants[1].patch = { text: "a".repeat(limit) };
  expectIssue(content, ["interfaces", 0, "variants", 0, "body"]);
  expectIssue(content, ["interfaces", 0, "variants", 1, "patch"]);
});

it("整份内容以紧凑 JSON 限 2M，单个响应体合规也会触发总量限制", () => {
  const content = example();
  const variants = Array.from({ length: 8 }, (_, i) => ({ id: String(i), label: "数据", body: "" }));
  content.interfaces[0].variants.push(...variants);
  const left = 2 * 1024 * 1024 - JSON.stringify(content).length;
  variants.forEach((v, i) => { v.body = "a".repeat(Math.floor(left / 8) + Number(i < left % 8)); });
  expect(mockContentSchema.safeParse(content).success).toBe(true);
  variants[0].body += "b";
  expectIssue(content, []);
});
it("接口主机只收主机名，流程触发器须有动作", () => {
  const content = example();
  content.interfaces[0].match.host = "https://example.test/path";
  expectIssue(content, ["interfaces", 0, "match", "host"]);
  content.flows[0].states[0].on = [{ interface: "save", variant: "ok" }];
  expectIssue(content, ["flows", 0, "states", 0, "on", 0]);
});

it("流程可以只记值，空的 remember 需要同时给出 goto", () => {
  const content = example();
  const state = content.flows[0].states[0];
  state.on = [{ interface: "save", variant: "ok", remember: {} }];
  expectIssue(content, ["flows", 0, "states", 0, "on", 0]);
  state.on[0].goto = "done";
  expect(mockContentSchema.safeParse(content).success).toBe(true);
  state.on = [{ interface: "save", variant: "ok", remember: { order: "$.order.id" } }];
  expect(mockContentSchema.safeParse(content).success).toBe(true);
});
