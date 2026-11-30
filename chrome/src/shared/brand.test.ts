import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BRAND_CENTER, BRAND_VIEWBOX, brandRing, brandSvg } from "./brand";

describe("omem 的标志", () => {
  it("圆环几何居中，大小两档外沿一样（和 logo.svg 的 8.5 一致）", () => {
    expect(BRAND_CENTER * 2).toBe(BRAND_VIEWBOX);
    for (const size of [16, 20, 22, 28, 48]) {
      const { r, width } = brandRing(size);
      expect(r + width / 2).toBe(8.5);
    }
  });

  it("浮层用的字符串是图形，不再是文字 o", () => {
    const svg = brandSvg(20);
    expect(svg).toContain('<circle cx="16" cy="16"');
    expect(svg).toContain('fill="var(--ink)"');
    expect(svg).not.toMatch(/>o</);
  });

  it("扩展图标的 SVG 和文档站的 logo 是同一个图形", () => {
    const icon = readFileSync(new URL("../../public/icons/icon.svg", import.meta.url), "utf8");
    expect(icon).toContain('rx="8"');
    expect(icon).toContain('fill="#1f2328"');
    expect(icon).toMatch(/<circle cx="16" cy="16" r="7"[^>]*stroke-width="3"/);
  });
});
