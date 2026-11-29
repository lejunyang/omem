import { expect, expectTypeOf, it } from "vitest";
import { compileMockSets, emptySetSelection } from "../chrome/src/shared/mock-compile.ts";
import type { MockContent as ChromeContent } from "../chrome/src/shared/mock-set.ts";
import { mockContentSchema, type MockContent } from "../src/mocks/schema.ts";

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
