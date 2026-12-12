import { expect, it } from "vitest";
import { plainAgentMarkup, plainAgentMarkupDeep } from "../../../src/kernel/base/agent-markup.ts";

it("reads a backend's citation markup as plain links", () => {
  const text = '故障仍在。<RichMediaReference>["https://example.com/a?x=1&y=2","https://example.com/b"]</RichMediaReference>\n下一段';
  expect(plainAgentMarkup(text)).toBe("故障仍在。（[链接1](https://example.com/a?x=1&y=2)　[链接2](https://example.com/b)）\n下一段");
  expect(plainAgentMarkup('看<RichMediaReference>["https://example.com/a"]</RichMediaReference>')).toBe("看（[链接](https://example.com/a)）");
  // Already linkified on the way: the encoded quote and bracket do not stay in the address.
  expect(plainAgentMarkup('<RichMediaReference>["[https://example.com/a\\"\\]](https://example.com/a%22%5D)</RichMediaReference>')).toBe("（[链接](https://example.com/a)）");
  expect(plainAgentMarkup("没有标签")).toBe("没有标签");
  expect(plainAgentMarkupDeep({ markdown: '<RichMediaReference>["https://example.com/a"]</RichMediaReference>', n: 1, list: ["x"] }))
    .toEqual({ markdown: "（[链接](https://example.com/a)）", n: 1, list: ["x"] });
});
