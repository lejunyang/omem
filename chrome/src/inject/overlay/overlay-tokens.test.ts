/// <reference types="node" />
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scopeTokensToHost } from "./overlay-tokens";

// 页面浮层的 token 是构建时从 shared/ui/tokens.css 换过来的：三种块都要换对，变量一个不少。
// vitest 里 CSS 的 ?raw 读出来是空的（不处理 CSS），所以这里用 fs 读同一个文件、只测换法；
// 构建产物里带没带上 token，e2e（pick-and-hook）看浮层的颜色。

const source = readFileSync(new URL("../../shared/ui/tokens.css", import.meta.url), "utf8");

describe("浮层的 token", () => {
  it("三种块都换到 :host 上", () => {
    const css = scopeTokensToHost(source);
    expect(css).not.toContain(":root");
    expect(css).toContain(":host {");
    expect(css).toContain(':host(:not([data-theme="light"])) {');
    expect(css).toContain(':host([data-theme="dark"]) {');
    // 不能出现 Shadow DOM 里不生效的 :host:not(...)
    expect(css).not.toMatch(/:host:not/);
  });

  it("变量和 tokens.css 一样多，值不变", () => {
    const names = (css: string) => [...css.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => `${match[1]}=${match[2].trim()}`);
    expect(names(source).length).toBeGreaterThan(50);
    expect(names(scopeTokensToHost(source))).toEqual(names(source));
  });
});
