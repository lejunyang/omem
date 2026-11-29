import { describe, expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { PanelMockResult } from "./mock-ui-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runPanelMockScenario: () => Promise<PanelMockResult>;
  }
}

// DevTools 面板的「Mock」页（新的接口 × 变体编辑器，替掉了旧的“组 + 规则”）。CDP 下由 Fetch 域执行同一份集，见 mock-sets.e2e.test.ts。
describe("DevTools Mock 页 e2e", () => {
  test("adds an interface from the page's requests, edits variants with a patch preview, saves, rebases after a conflict and reverts", async () => {
    const result = await commands.runPanelMockScenario();

    expect(result.addedInterface).toContain("/api/other");
    expect(result.dirtyBadge).toMatch(/\d+ 处没保存/);
    // 透传后改：对着采样到的真实响应，total 2 → 3
    expect(result.previewText).toContain('"total": 2');
    expect(result.previewText).toContain('"total": 3');
    expect(result.issueText).toContain("接口「退款列表」");
    expect(result.savedNote).toBe("存成了第 2 版");
    expect(result.savedRevision).toBe(2);
    expect(result.savedVariant).toEqual({ total: 9 });
    expect(result.conflictShown).toBe(true);
    expect(result.rebasedRevision).toBe(4);
    expect(result.rebasedHasBoth).toBe(true);
    expect(result.revertedRevision).toBe(5);
    expect(result.revertedVariants).toEqual(["real"]);
    // 流程某一步让哪个接口用哪个变体：都是下拉选的
    expect(result.flowBind).toContain("GET /api/items");
    expect(result.flowBind).toContain("真实");
    // 流程状态的名字、维度取值的登录态档案：DevTools 里填了保存进集，侧边栏照着显示
    expect(result.flowLabel).toBe("等提交");
    expect(result.dimensionLogin).toBe("测试账号 A");
    expect(result.sideFlow).toEqual(["等提交"]);
    expect(result.sideLogin).toContain("要用登录态「测试账号 A」");
    expect(result.sideLogin).toContain("账号类型「商家」");
    expect(result.sideLoginButton).toBe(true);
  });
});
