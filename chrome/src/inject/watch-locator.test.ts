import { describe, expect, it } from "vitest";
import { locateWatchElement } from "./watch-locator.ts";

/** 定位只依赖少量 DOM 字段，实际注入在扩展 e2e 验证。 */
function fixture() {
  const root = { querySelector: () => null } as unknown as Document;
  function element(tagName: string, textContent: string, previousElementSibling: Element | null = null, label?: string) {
    return {
      tagName, textContent, previousElementSibling, parentElement: null, ownerDocument: root,
      querySelector: () => null, getAttribute: (name: string) => name === "aria-label" ? label ?? null : null
    } as unknown as Element;
  }
  const left = element("BUTTON", "状态", element("H2", "项目 A"));
  const right = element("BUTTON", "状态", element("H2", "项目 B"));
  const counter = element("SPAN", "失败", element("H2", "项目 A"));
  const replaced = element("BUTTON", "另一个", element("H2", "项目 A"), "另一个");
  const selectors: Record<string, Element[]> = { ".status": [left, right, counter], "#counter": [counter], "#old": [replaced], "*": [left, right, counter, replaced] };
  root.querySelectorAll = ((css: string) => {
    if (css === "[") throw new SyntaxError();
    return selectors[css] ?? [];
  }) as unknown as typeof root.querySelectorAll;
  return { root, left, right, counter };
}

describe("盯住定位", () => {
  it("唯一路径能读到变过的正文，识别路径开头的省略符", () => {
    const { root, counter } = fixture();
    expect(locateWatchElement(root, { css: "… > #counter", name: "通过", heading: "项目 A" })).toBe(counter);
  });
  it("重名时用角色和所在标题收窄，无法区分时返回找不到", () => {
    const { root, right } = fixture();
    const anchor = { css: ".status", role: "button", name: "状态" };
    expect(locateWatchElement(root, { ...anchor, heading: "项目 B" })).toBe(right);
    expect(locateWatchElement(root, anchor)).toBeUndefined();
  });
  it("路径消失、变成无效 CSS 或命中另一个显式名字时，用语义锚点找回", () => {
    const { root, left } = fixture();
    for (const css of ["#gone", "[", "#old"]) {
      expect(locateWatchElement(root, { css, role: "button", name: "状态", heading: "项目 A" })).toBe(left);
    }
  });
});
