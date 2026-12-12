import { expect, expectTypeOf, it } from "vitest";
import { compileMockSets, emptySetSelection } from "../../../chrome/src/shared/mock/mock-compile.ts";
import type { MockContent as ChromeContent } from "../../../chrome/src/shared/mock/mock-set.ts";
import { mockContentSchema, type MockContent } from "../../../src/loops/mocks/schema.ts";

it("扩展独立安装时使用的内容类型与宿主 schema 双向兼容", () => {
  expectTypeOf<ChromeContent>().toExtend<MockContent>();
  expectTypeOf<MockContent>().toExtend<ChromeContent>();
  const input: ChromeContent = {
    interfaces: [{ id: "api", label: "详情", match: { method: "GET", path: "/items/:id" },
      variants: [{ id: "detail", label: "返回详情", body: { value: "{{item}}" } }] }],
    dimensions: [], switches: [], flows: [], scenes: [],
  };
  const content = mockContentSchema.parse(input);
  const entries = compileMockSets([{ id: "set", content }], { set: { ...emptySetSelection(), remembered: { item: false } } });
  expect(entries[0].variant.body).toEqual({ value: false });
});

it("状态名称和维度登录态档案可保存，旧扩展编译仍能读取接口变体", () => {
  const input: MockContent = {
    interfaces: [{ id: "api", label: "详情", match: { method: "GET", path: "/items" },
      variants: [{ id: "detail", label: "返回详情", body: { value: 1 } }] }],
    dimensions: [{ id: "account", label: "账号", values: [{ id: "seller", label: "商家", variants: { api: "detail" }, loginProfile: "seller-login" }] }],
    switches: [], flows: [{ id: "submit", label: "提交", initial: "ready", states: [{ id: "ready", label: "待提交" }] }], scenes: [],
  };
  const content = mockContentSchema.parse(input);
  expect(content.flows[0].states[0].label).toBe("待提交");
  expect(content.dimensions[0].values[0].loginProfile).toBe("seller-login");
  const compatible: ChromeContent = content;
  const entries = compileMockSets([{ id: "set", content: compatible }], { set: emptySetSelection() });
  expect(entries[0].variant.body).toEqual({ value: 1 });
});
