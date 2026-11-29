import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { ActUiScenario } from "./act-ui-browser-commands.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    runActUiScenario(): Promise<ActUiScenario>;
  }
}

test("「操作」页：在场、任务步骤、暂停停下、等批准、登录接管、横幅、popup、页面胶囊和管理页", { timeout: 240_000 }, async () => {
  const r = await commands.runActUiScenario();
  // 名单为空时的引导、没连 omem、空闲
  expect(r.offShown).toBe(true);
  expect(r.sitesOpened).toBe("#sites");
  expect(r.noOmemShown).toBe(true);
  expect(r.idleShown).toBe(true);
  // 在场 / 不在场随条件变：没键鼠的那一条打叉
  expect(r.presentOn).toContain("你在场");
  expect(r.presentOn).toContain("刚才有键鼠操作");
  expect(r.presentOff).toContain("你不在场");
  expect(r.presentOff).toContain("一分钟没有键鼠操作");
  expect(r.idleReasonOk).toBe("false");
  // 任务的步骤进度、页面顶部的胶囊、导航上的点
  expect(r.stepStates).toEqual(["done", "done", "current", "todo"]);
  expect(r.meta).toContain("助手临场操作");
  expect(r.meta).toContain("第 3 / 4 步");
  expect(r.capsuleText).toContain("omem 助手");
  expect(r.capsuleText).toContain("第 3 / 4 步");
  expect(r.navDot).toBe(true);
  // 暂停、胶囊上继续、停下
  expect(r.capsulePaused).toContain("已暂停");
  expect(r.stopResult.ok).toBe(false);
  expect(r.capsuleGone).toBe(true);
  // 等批准：横幅、角标、popup；批准后放行并消失；拒绝；别处先答了消失
  expect(r.bannerText).toContain("助手等你批准 1 个写请求");
  expect(r.navCount).toBe("1");
  expect(r.popupChip).toBe("等你批准 1");
  expect(r.bannerOpensAct).toBe(true);
  expect(r.pendingLine).toContain("POST");
  expect(r.pendingLine).toContain("/write/pending");
  expect(r.approvedResult.ok).toBe(true);
  expect(r.approvedWrite).toBe(true);
  expect(r.pendingAfterApprove).toBe(0);
  expect(r.deniedResult.ok).toBe(false);
  expect(r.deniedWrite).toBe(false);
  expect(r.goneAfterElsewhere).toBe(true);
  // 登录框停下 → 继续
  expect(r.loginShown).toContain("助手停在这里等你登录");
  expect(r.capsuleLogin).toContain("等你登录");
  expect(r.loginResult.ok).toBe(true);
  // 胶囊不进「选择」的截图；最近的记录
  expect(r.capsuleHiddenOnCapture).toBe(true);
  expect(r.recentRows).toBeGreaterThan(3);
  // 管理页
  expect(r.adminStatus).toContain("已登记到 omem");
  expect(r.renamedHello).toBe("测试用的浏览器");
  expect(r.adminUsage).toMatch(/最近 \d+ 次写请求/);
});
