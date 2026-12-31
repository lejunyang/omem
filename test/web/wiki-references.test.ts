import { describe, expect, it } from "vitest";
import { copyHref, headingFor, knowledgeTarget, legacyReferences, pageRoute } from "../../web/src/lib/wiki-references.ts";

describe("可读引用", () => {
  const base = { space: "项目甲", slug: "操作/指南" };

  it("相对页链只在当前 Wiki 文件中解析，保留目录和小节", () => {
    expect(knowledgeTarget("../规则/到账.md#例外", base)?.href).toBe("omem://spaces/项目甲/wiki/规则/到账.md#例外");
    expect(knowledgeTarget("./同级.md", base)?.target.path).toBe("操作/同级");
    expect(knowledgeTarget("omem://spaces/项目乙/wiki/规则/到账.md#例外", base)?.target.space).toBe("项目乙");
    for (const href of ["./README.md", "../规则/到账.md#例外", "README.md"]) expect(knowledgeTarget(href)).toBeUndefined();
    for (const href of ["src/main.ts:23", "README.md:30", "#索引.md", "//example.com/notes.md", "https://example.com/notes.md", "src:material", "#标题"]) {
      expect(knowledgeTarget(href, base)).toBeUndefined();
    }
  });

  it("保留行段，非法路径和无效行号不能退回本地材料查找", () => {
    const href = "omem://spaces/项目乙/sources/文档/使用%20指南.md#L12-L15";
    expect(knowledgeTarget(href)?.href).toBe(href);
    for (const path of [
      "../../越界.md", "./%2e%2e/越界.md", "omem://spaces/项目甲/wiki/a%2Fb.md", "omem://spaces/项目甲/wiki/%xx.md",
      "omem://spaces/项目甲/sources/文件#L0", "omem://spaces/项目甲/definitions/口径.md#L3-L1", "omem://other/page.md", "omem://spaces/shop/profiles/人物/示例#错误",
    ]) expect(knowledgeTarget(path, base)).toBeNull();
  });

  it("原双括号、材料、消息和记忆在正文可点，示例或转义保留原样", () => {
    const old = "[[manual/start|入门]] src:abcdefgh#L2-L6 mem:abcdefgh msg:abcdefgh";
    expect(legacyReferences(old)).toBe("[入门](wiki:manual%2Fstart) [原文 L2-L6](src:abcdefgh#L2-L6) [记忆](mem:abcdefgh) [消息](msg:abcdefgh)");
    const example = ["`" + old + "`", "~~~md", old, "~~~", "    " + old, "\\[[manual/start]]", "[原文](src:abcdefgh#L2-L6)", "<code>" + old + "</code>"].join("\n");
    expect(legacyReferences(example)).toBe(example);
  });

  it("复制地址只用已知的引用和有效行段，不给页面附加行号", () => {
    const source = "omem://spaces/shop/definitions/说明.md";
    expect(copyHref(source, { from: 2, to: 4 }, 5)).toBe(source + "#L2-L4");
    expect(copyHref(source, { from: 3 }, 3)).toBe(source + "#L3");
    expect(copyHref(source, { from: 2, to: 5 }, 4)).toBe(source);
    expect(copyHref(source, { from: NaN })).toBe(source);
    const page = "omem://spaces/shop/wiki/说明.md#例外";
    expect(copyHref(page, { from: 2 })).toBe(page);
    expect(copyHref("javascript:alert(1)")).toBeUndefined();
    expect(copyHref()).toBeUndefined();
  });

  it("标题重复或缺失时不猜，路由将小节作为独立片段", () => {
    const heading = { id: "s-2", textContent: "QA Notes" };
    expect(headingFor([heading], "qa-notes")).toBe(heading);
    expect(headingFor([heading], "s-2")).toBe(heading);
    expect(headingFor([heading], "缺失")).toBeUndefined();
    expect(headingFor([heading, { ...heading, id: "s-3" }], "QA Notes")).toBeUndefined();
    expect(pageRoute("shop", "rules/detail", "A #2")).toBe("/wiki/shop/rules/detail#A%20%232");
  });
});
