import { expect, it } from "vitest";
import { memoryLinks } from "../../web/src/modules/memory/lib/memory-links.ts";

it("记忆的旧链接按记录空间解析，保留标题、目录和章节", () => {
  const text = "按 [[规则/到账]]、[[项目乙:旧目录/到账#例外|旧约定]] 和 [说明](wiki:规则%2F说明.md#第%201节) 办理。";
  expect(memoryLinks(text, "项目甲").map(l => l.part)).toEqual([
    { text: "规则/到账", target: { kind: "page", space: "项目甲", slug: "规则/到账" } },
    { text: "旧约定", target: { kind: "page", space: "项目乙", slug: "旧目录/到账", fragment: "例外" } },
    { text: "说明", target: { kind: "page", space: "项目甲", slug: "规则/说明", fragment: "第 1节" } },
  ]);
  expect(memoryLinks(text).map(l => text.slice(l.start, l.end))).toEqual(["[[项目乙:旧目录/到账#例外|旧约定]]"]);
});

it("可读地址交给引用解析，普通文字、示例、无效链接和原有材料引用留在原位置", () => {
  const page = "omem://spaces/项目甲/wiki/流程/确认.md#注意事项";
  const source = "omem://spaces/项目乙/sources/说明.md#L2-L5";
  const text = `[说明](${page})，见 <${source}>、[依据](src:example#L3) 和 mem:example。`;
  expect(memoryLinks(text).map(l => l.part)).toEqual([{ text: "说明", href: page }, { text: source, href: source }]);
  expect(memoryLinks("普通文字 <b>正文</b> `[[手册]]` [说明](./说明.md) [坏链接](omem://spaces/甲/wiki/../说明.md) [坏链接](wiki:甲:../说明)", "甲")).toEqual([]);
});
