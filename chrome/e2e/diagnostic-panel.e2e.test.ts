import { expect, test } from "vitest";
import { commands } from "vitest/browser";
import type { DiagnosticPanelResult } from "./diagnostic-panel-commands";

declare module "vitest/browser" {
  interface BrowserCommands {
    runDiagnosticPanelScenario: (origin: string) => Promise<DiagnosticPanelResult>;
  }
}

test("侧边栏「诊断」页：角标跟着报错变，展开看栈和代码，去掉和撤销，问 omem 时不带去掉的那条", { timeout: 150_000 }, async () => {
  const result = await commands.runDiagnosticPanelScenario(window.location.origin);
  expect(result.badgeBefore).toBe("");
  expect(Number(result.badgeAfter)).toBeGreaterThanOrEqual(6);
  expect(result.rows).toBeGreaterThanOrEqual(5);
  // 同一处异常抛了三次，合成一条
  expect(result.firstKind).toBe("TypeError");
  expect(result.firstTimes).toBe("×3");
  expect(result.stackShown).toBe(true);
  expect(result.snippetMarked).toContain("refundAmount");
  expect(result.rowsAfterRemove).toBe(result.rows - 1);
  expect(result.undoText).toContain("去掉了 1 条");
  expect(result.rowsAfterUndo).toBe(result.rows);
  // omem 收到的：本人的话、异常、500 的请求、截图；去掉的 403 不在
  expect(result.askText).toContain("点批量通过以后抽屉白屏");
  expect(result.askText).toContain("refundAmount");
  expect(result.askRequests).toContain("batch-approve");
  for (const detail of ["api/stock", "api/prices", "trace-sent", "trace-received", "库存不足", "pageSize", "CNY"]) {
    expect(result.askRequests).toContain(detail);
  }
  expect(result.askRequests).not.toContain("private-");
  expect(result.askRequests).not.toContain("verification-status");
  expect(result.hasScreenshot).toBe(true);
  // 同源换页后，两条 200 和三条失败记录折到上一页。
  expect(result.previousText).toMatch(/^上一页的 5 条/);
  expect(result.currentRowsAfterNav).toBe(0);
  expect(result.rowsWithPrevious).toBe(5);
  expect(result.emptyTitle).toBe("还没有请求或报错");
});
