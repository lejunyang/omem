import type { Page } from "playwright";
import { expect } from "vitest";

type ShowNotification = (body: string) => Promise<void>;

export async function checkDiagramSizing(page: Page, notifications: ShowNotification) {
  await notifications(["```mermaid", "flowchart LR", "A[申请退货] --> B[仓库签收] -->|通过| C[原路退款]", "```"].join("\n"));
  const view = page.getByRole("region", { name: "图表，可左右滚动" });
  const fit = page.getByRole("button", { name: "看全图" });
  await view.waitFor();
  expect(await view.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  expect(await view.locator(".edgeLabel rect.background").first().evaluate(el => getComputedStyle(el).opacity)).toBe("1");
  await view.press("ArrowRight");
  await page.waitForFunction(() => document.querySelector(".mermaid-view")!.scrollLeft > 0);
  const position = await view.evaluate(el => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft;
  });
  await fit.press("Enter");
  const panel = page.locator(".mermaid-view");
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.getByRole("button", { name: "按原尺寸查看" }).click();
  expect(await view.evaluate(el => el.scrollLeft)).toBe(position);
  await page.setViewportSize({ width: 1440, height: 900 });
  await fit.waitFor({ state: "hidden" });
  expect(await panel.locator("svg").isVisible()).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  await fit.waitFor();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
}

export async function checkDiagramRetry(page: Page, notifications: ShowNotification) {
  await notifications(["```mermaid", "flowchart LR", "A -->", "```"].join("\n"));
  const retry = page.locator(".mermaid-failed").getByRole("button", { name: "重试" });
  await retry.click();
  await page.locator(".mermaid-failed button:enabled").waitFor();
  expect(await page.locator(".mermaid-box pre").allTextContents()).toEqual(["flowchart LR\nA -->"]);
  expect(await page.locator(".mermaid-tools").count()).toBe(0);
}
