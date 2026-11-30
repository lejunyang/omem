import { describe, expect, it } from "vitest";
import { DISCLOSURE_GROUPS, PRIVACY_POLICY_URL } from "./data-disclosure";

// 连接表单上的披露：三类都在、每类有内容、隐私政策链到文档站（GitHub Pages 的 /omem/ 下，cleanUrls 不带 .html）。
describe("连接表单上的披露", () => {
  it("三类按顺序：自动发的、点了才发的、只留在本地的；每类都有条目", () => {
    expect(DISCLOSURE_GROUPS.map((group) => group.id)).toEqual(["auto", "on-click", "local"]);
    for (const group of DISCLOSURE_GROUPS) expect(group.items.length).toBeGreaterThan(0);
  });

  it("自动发的一类写明了「这一页」只在同意过的站点上查、Mock 每个标签页都查", () => {
    const auto = DISCLOSURE_GROUPS[0].items;
    expect(auto.find((item) => item.title === "这一页")?.text).toContain("同意过的站点");
    expect(auto.find((item) => item.title === "Mock")?.text).toContain("主机名和路径");
  });

  it("隐私政策是文档站的 chrome-privacy 页", () => {
    expect(PRIVACY_POLICY_URL).toBe("https://lejunyang.github.io/omem/chrome-privacy");
  });
});
