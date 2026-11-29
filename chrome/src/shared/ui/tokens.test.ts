/// <reference types="node" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// token 漂移检查：扩展的 tokens.css 和 omem 网页的 web/src/styles.css 同名同值（设计说明第 7 节）。
// 网页里有、扩展没有的只允许网页布局用的几个；扩展自己补的（--code-*）不在网页里，不比。

const NOT_FOR_EXTENSION = new Set(["--sidebar"]);

/** 取出某个选择器开头的那一块里的变量（只认 `--名字: 值;` 一行一个）。 */
function block(css: string, start: string): Map<string, string> {
  const at = css.indexOf(start);
  if (at < 0) throw new Error(`找不到 ${start}`);
  const body = css.slice(at + start.length, css.indexOf("}", at));
  const vars = new Map<string, string>();
  for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars.set(match[1], match[2].replace(/\s+/g, " ").trim());
  return vars;
}

const web = readFileSync(new URL("../../../../web/src/styles.css", import.meta.url), "utf8");
const ext = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");

describe("扩展的 token 和 omem 网页一致", () => {
  for (const [name, start] of [
    ["浅色", ":root {"],
    ["深色（跟随系统）", ':root:not([data-theme="light"]) {'],
    ["深色（强制）", ':root[data-theme="dark"] {']
  ] as const) {
    it(name, () => {
      const webVars = block(web, start);
      const extVars = block(ext, start);
      expect(webVars.size).toBeGreaterThan(10);
      for (const [key, value] of webVars) {
        if (NOT_FOR_EXTENSION.has(key)) continue;
        expect(extVars.get(key), key).toBe(value);
      }
    });
  }
});
