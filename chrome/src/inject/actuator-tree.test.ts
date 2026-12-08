import { afterEach, expect, test, vi } from "vitest";
import { queryDeep, shadowOf, splitShadowSelector, treeElements } from "./actuator-tree.ts";
afterEach(() => vi.unstubAllGlobals());
function fixture() {
  const button = { tagName: "BUTTON", children: [], shadowRoot: null } as unknown as Element;
  const inner = { children: [button], querySelectorAll: (css: string) => css === "button" ? [button] : [] } as unknown as ShadowRoot;
  const host = { tagName: "DIV", children: [], shadowRoot: inner } as unknown as Element;
  const closed = { tagName: "DIV", children: [], shadowRoot: null } as unknown as Element;
  const root = { children: [host, closed], querySelectorAll: (css: string) => css === "#host" ? [host] : [] } as unknown as Document;
  return { root, host, closed, inner, button };
}
test("普通 CSS 穿透 open root，显式 >>> 只进入匹配宿主", () => {
  const { root, button } = fixture();
  expect(queryDeep(root, "button")).toEqual([button]);
  expect(queryDeep(root, "#host >>> button")).toEqual([button]);
  expect(queryDeep(root, "#other >>> button")).toEqual([]);
});
test("Chrome closed root API 和 open 回退，元素上限按总数算", () => {
  const { root, closed, inner, button } = fixture();
  expect(shadowOf(closed)).toBeNull();
  vi.stubGlobal("chrome", { dom: { openOrClosedShadowRoot: (el: Element) => el === closed ? inner : null } });
  expect(shadowOf(closed)).toBe(inner);
  expect(treeElements(root, 2)).toHaveLength(2);
  expect(queryDeep(root, "button")).toEqual([button]);
});
test("解析多层路径保留引号、函数和转义里的分隔符", () => {
  expect(splitShadowSelector('div[data-x="a >>> b"] >>> span >>> button')).toEqual(['div[data-x="a >>> b"]', "span", "button"]);
  expect(splitShadowSelector(':is([data-x="a>>>b"]) >>> button')).toEqual([':is([data-x="a>>>b"])', "button"]);
});
