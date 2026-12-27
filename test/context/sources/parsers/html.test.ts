import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "../../../../src/context/sources/html.ts";

describe("平台导入的 HTML", () => {
  it("保留损坏的字符引用，其他文字照常解码", () => {
    expect(htmlToMarkdown("<p>编号 &#x110000; &#55296; &#0; &constructor; &#x1f34e; &#65; &amp;</p>"))
      .toBe("编号 &#x110000; &#55296; &#0; &constructor; 🍎 A &");
  });

  it("长表格的行数不受函数参数个数限制", () => {
    const table = "<table><tr><th>名称</th></tr>" + "<tr><td>订单</td></tr>".repeat(140_000) + "</table>";
    const lines = htmlToMarkdown(table).split("\n");
    expect(lines.length).toBe(140_002);
    expect(lines.slice(0, 2)).toEqual(["| 名称 |", "| --- |"]);
    expect(lines.at(-1)).toBe("| 订单 |");
  });
});
