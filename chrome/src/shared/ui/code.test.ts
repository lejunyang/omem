import { describe, expect, it } from "vitest";
import { type DiffLine, foldDiff, jsonLineTokens } from "./code";

describe("JSON 着色", () => {
  it("分出键、字符串、数字、字面量和标点，拼回去和原文一样", () => {
    const line = '  "id": "r-1", "amount": 12.5, "urgent": true, "x": null }';
    const tokens = jsonLineTokens(line);
    expect(tokens.map((t) => t.text).join("")).toBe(line);
    expect(tokens.filter((t) => t.kind === "key").map((t) => t.text)).toEqual(['"id"', '"amount"', '"urgent"', '"x"']);
    expect(tokens.filter((t) => t.kind === "str").map((t) => t.text)).toEqual(['"r-1"']);
    expect(tokens.filter((t) => t.kind === "num").map((t) => t.text)).toEqual(["12.5"]);
    expect(tokens.filter((t) => t.kind === "lit").map((t) => t.text)).toEqual(["true", "null"]);
  });

  it("字符串里的转义引号不截断；认不出的部分当普通文字", () => {
    const tokens = jsonLineTokens('"a\\"b" // 注释');
    expect(tokens[0]).toEqual({ kind: "str", text: '"a\\"b"' });
    expect(tokens.map((t) => t.text).join("")).toBe('"a\\"b" // 注释');
  });
});

describe("差异的折叠", () => {
  const same = (text: string): DiffLine => ({ kind: "same", text });
  const lines: DiffLine[] = [same("a"), same("b"), same("c"), { kind: "del", text: "d" }, { kind: "add", text: "D" }, same("e"), same("f"), same("g"), same("h")];

  it("改动前后各留一行，其余连续没变的折起来", () => {
    const segments = foldDiff(lines);
    expect(segments.map((s) => (s.type === "fold" ? `fold${s.count}` : s.lines.map((l) => l.text).join("")))).toEqual(["fold2", "cdDe", "fold3"]);
  });

  it("只差一行没变的不折（折了反而更长）", () => {
    const segments = foldDiff([same("a"), same("b"), { kind: "add", text: "c" }]);
    expect(segments).toEqual([{ type: "lines", lines: [same("a"), same("b"), { kind: "add", text: "c" }] }]);
  });

  it("没有改动时整段原样", () => {
    expect(foldDiff([same("a"), same("b"), same("c")])).toEqual([{ type: "lines", lines: [same("a"), same("b"), same("c")] }]);
  });
});
