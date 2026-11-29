import { describe, expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { AdminMockResult, SidepanelMockResult } from "./mock-ui-browser-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runSidepanelMockScenario: () => Promise<SidepanelMockResult>;
    runAdminMockScenario: () => Promise<AdminMockResult>;
  }
}

// 侧边栏「Mock」页和管理页「Mock 集」：真实扩展、真实页面请求；侧边栏这条连着真的 omem（助手的提议经 omem 的工具接口交）。
describe("Mock 界面 e2e", () => {
  test("sidepanel: scenes, dimensions, switches, overrides, hits, saving the page as a scene, and the assistant's proposal", async () => {
    const r = await commands.runSidepanelMockScenario();

    expect(r.navDot).toBe(true);
    expect(r.repoLine).toContain("还没认出这是哪个仓库");
    expect(r.afterScene).toEqual([{ total: 5, list: [1, 2, 3, 4, 5] }, { role: "agent" }]);
    expect(r.afterDimension).toEqual({ role: "merchant" });
    expect(r.afterSwitchOff).toMatchObject({ real: true });
    expect(r.overrideRow).toContain("多条");
    expect(r.afterClear).toMatchObject({ real: true });
    expect(r.hitsText).toContain("维度 账号类型");
    expect(r.sampleCount).toMatch(/采到 [1-9]/);
    expect(r.savedScene).toBeTruthy();
    expect(r.savedRevision).toBe(2);
    expect(r.mine).toBe("退款列表返回 3 条，其中一条是失败");
    expect(r.waiting).toBe(true);
    expect(r.proposalTitle).toBe("给「退款列表」改一个变体");
    expect(r.proposalDiff).toContain('"total": 3');
    expect(r.cardsOnce).toBe(1);
    expect(r.afterTry).toEqual({ total: 3, list: [1, 2, { id: 3, status: "failed" }] });
    expect(r.trialNotice).toBe(true);
    expect(r.acceptedRevision).toBe(3);
    expect(r.afterAccept).toEqual(r.afterTry);
    // 不是这段对话交的提议（没有对话来源）不显示
    expect(r.strangerCards).toBe(0);
    expect(r.conflictText).toContain("集已经被别人改过");
    // 新对话：清掉卡片、提示下一句开新对话、能撤销；发出以后 omem 里多一段对话；再打开只认新的那一段
    expect(r.freshNotice).toContain("下一句会开一个新对话");
    expect(r.cardsAfterNew).toBe(0);
    expect(r.cardsAfterUndo).toBe(1);
    expect(r.talksAfter).toBe(r.talksBefore + 1);
    expect(r.cardsAfterReopen).toBe(0);
  });

  test("admin page: import with validation, export and delete Mock sets", async () => {
    const r = await commands.runAdminMockScenario();

    expect(r.badImport).toContain("坏场景");
    expect(r.importedRow).toContain("导入的退款改造");
    expect(r.importedRow).toContain("本机");
    expect(r.exported).toMatchObject({ name: "导入的退款改造", sites: [{ host: "shop.example.test" }], repo: null });
    expect(r.rowsAfterDelete).toBe(0);
  });
});
