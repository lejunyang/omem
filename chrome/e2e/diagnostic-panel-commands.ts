import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { extensionIdOf } from "./admin-browser-commands";
import { connectSidepanel, startOmem } from "./omem-browser-commands";
import assert from "node:assert/strict";

// 侧边栏「诊断」页的 e2e：真实扩展、真实 omem。测试页（e2e/diagnostic-page-fixture.html）点一下会抛三次同一处异常、
// 发两个失败的请求（这里用 page.route 回 500 / 403）、一张图 404。看导航角标、展开调用栈和代码、去掉一条再撤销、
// 再去掉一条后「问 omem」，到 omem 的对话里核对：报错和失败请求在，去掉的那条不在。

export interface DiagnosticPanelResult {
  badgeBefore: string;
  badgeAfter: string;
  rows: number;
  firstKind: string;
  firstTimes: string;
  stackShown: boolean;
  snippetMarked: string;
  rowsAfterRemove: number;
  undoText: string;
  rowsAfterUndo: number;
  askText: string;
  /** omem 渲染的“失败请求”那张表（代码片段里也有接口地址，只看表） */
  askRequests: string;
  hasScreenshot: boolean;
  emptyTitle: string;
  /** 同标签页同源换页以后 */
  previousText: string;
  currentRowsAfterNav: number;
  rowsWithPrevious: number;
}

type CommandContext = { context: BrowserContext };

/** 测试页上两个接口和那张图：真实的失败状态码（Vite 会把不认识的地址回退成页面，所以这里自己回）。 */
export async function routeDiagnosticFixture(page: Page): Promise<void> {
  await page.route("**/e2e/api/refunds/batch-approve", (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"批量通过失败"}' }));
  await page.route("**/e2e/api/merchants/**", (route) => route.fulfill({ status: 403, contentType: "application/json", body: '{"error":"没有权限"}' }));
  await page.route("**/e2e/static/img/**", (route) => route.fulfill({ status: 404, body: "" }));
}

const runDiagnosticPanelScenario: BrowserCommand<[string], DiagnosticPanelResult> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as CommandContext;
  const omem = await startOmem();
  const extensionId = await extensionIdOf(context);
  const side = await context.newPage();
  const page = await context.newPage();
  try {
    await connectSidepanel(context, side, extensionId, omem.url);
    await side.evaluate(() => chrome.storage.local.set({ "omem.diagnostic.console": true, "omem.sidepanel.view": "diagnostic" }));

    await routeDiagnosticFixture(page);
    await page.goto(`${origin}/e2e/diagnostic-page-fixture.html`);
    await page.route("**/e2e/api/stock?*", route => route.fulfill({
      status: 200, contentType: "application/json", headers: { "X-Response-Trace": "trace-received", "X-Api-Key": "private-response" },
      body: JSON.stringify({ ok: false, token: "private-body", message: "库存不足" })
    }));
    await page.route("**/e2e/api/prices", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ list: "示例".repeat(20_000), currency: "CNY" }) }));
    await page.evaluate(async () => {
      await fetch("./api/stock?token=private-query", { method: "POST",
        headers: { "Content-Type": "application/json", "X-Request-Trace": "trace-sent", "X-Api-Key": "private-header" },
        body: JSON.stringify({ pageSize: 25, password: "private-upload" }) }).then(r => r.json());
      await new Promise<void>(resolve => {
        const xhr = new XMLHttpRequest();
        xhr.open("GET", "./api/prices");
        xhr.responseType = "json";
        xhr.onloadend = () => resolve();
        xhr.send();
      });
    });
    await page.bringToFront();
    await page.waitForTimeout(300);
    await side.bringToFront();
    await side.reload();
    const tab = side.getByTestId("side-tab-diagnostic");
    await side.getByTestId("diag-page").waitFor();
    const stock = side.getByTestId("diag-item").filter({ hasText: "api/stock" });
    await stock.getByTestId("diag-toggle").click();
    await stock.getByText(/库存不足/).first().waitFor({ timeout: 8000 });
    await stock.getByTestId("diag-only").click();
    await side.getByRole("button", { name: "恢复全部" }).click();
    await stock.getByTestId("diag-toggle").click();
    const badgeBefore = (await tab.locator(".side-tab-count").allTextContents()).join("");

    // 在测试页上出错：侧边栏不用刷新，角标和列表跟着变
    await page.bringToFront();
    await page.click("#trigger");
    await page.waitForTimeout(800);
    await side.bringToFront();
    await side.waitForFunction(() => Number(document.querySelector("[data-testid=side-tab-diagnostic] .side-tab-count")?.textContent ?? 0) >= 6, undefined, { timeout: 15_000 });
    const badgeAfter = (await tab.locator(".side-tab-count").textContent()) ?? "";
    const items = side.getByTestId("diag-item");
    await side.waitForFunction(() => document.querySelectorAll("[data-testid=diag-item]").length >= 7, undefined, { timeout: 10_000 });
    const rows = await items.count();

    // 合成的那条异常：×3，展开看调用栈和出错处的代码（出错行标出来）
    const typeError = items.filter({ hasText: "TypeError" }).first();
    const firstKind = (await typeError.locator(".diag-kind").textContent()) ?? "";
    const firstTimes = (await typeError.locator(".diag-times").textContent()) ?? "";
    await typeError.getByTestId("diag-toggle").click();
    const stackShown = await typeError.getByTestId("diag-stack").isVisible();
    const snippetMarked = (await typeError.locator(".ui-code-line.is-mark").textContent().catch(() => "")) ?? "";
    await side.screenshot({ path: "e2e/__screenshots__/diag-open.png" });

    // 去掉 403 那条，再撤销；然后去掉它发送
    const forbidden = () => items.filter({ hasText: "verification-status" });
    await forbidden().getByTestId("diag-remove").click();
    const rowsAfterRemove = await items.count();
    const undoText = (await side.getByTestId("diag-undo").textContent()) ?? "";
    await side.getByTestId("diag-undo").getByRole("button", { name: "撤销" }).click();
    const rowsAfterUndo = await items.count();
    await forbidden().getByTestId("diag-remove").click();

    await side.getByTestId("diag-text").fill("点批量通过以后抽屉白屏");
    // 截图只截前台的标签页：真的侧边栏里网页就在前台；这里侧边栏是个标签页，发之前把测试页切到前台
    await page.bringToFront();
    await side.getByTestId("diag-ask").click();
    await side.locator(".send-result.is-done").waitFor({ timeout: 30_000 });
    const askLink = (await side.locator(".send-result a").first().getAttribute("href")) ?? "";
    const conversationId = decodeURIComponent(askLink.split("/ask/")[1] ?? "");
    const conversation = (await (await fetch(`${omem.url}/api/conversations/${encodeURIComponent(conversationId)}`)).json()) as { messages: Array<{ role: string; text: string }> };
    const askText = conversation.messages.find((message) => message.role === "user")?.text ?? "";
    // 假 ACP 会回复整段上下文，足够验证原先被截掉的 600 字以后内容。追问必须沿用同一个会话。
    await side.bringToFront();
    const sheet = side.getByTestId("conversation-sheet");
    await sheet.waitFor();
    await sheet.getByTestId("conversation-assistant").first().waitFor({ timeout: 35_000 });
    assert.ok((await sheet.getByTestId("conversation-assistant").first().innerText()).length > 600);
    const follow = "请比较两次请求的响应头";
    await side.getByTestId("conversation-draft").fill(follow);
    await side.getByTestId("conversation-send").click();
    await sheet.getByTestId("conversation-assistant").nth(1).waitFor({ timeout: 35_000 });
    const updated = await (await fetch(`${omem.url}/api/conversations/${encodeURIComponent(conversationId)}`)).json();
    assert.equal(updated.messages.filter((m: { role: string }) => m.role === "user").at(-1).text, follow);
    await side.reload();
    await side.getByTestId("conversation-reopen").click();
    await sheet.getByTestId("conversation-user").filter({ hasText: follow }).waitFor();
    await side.screenshot({ path: "e2e/__screenshots__/diag-sent.png" });
    // 任务需要确认时，从顶部切到「操作」页，不能被对话盖住。切回来后仍能重开。
    await side.getByTestId("side-tab-act").press("Enter");
    await sheet.waitFor({ state: "hidden" });
    await tab.click();
    await side.getByTestId("conversation-reopen").click();
    await sheet.getByTestId("conversation-user").filter({ hasText: follow }).waitFor();
    // 报文中可能带有来自网页的 HTML。保留排版和普通链接，不加载网页资源或运行脚本。
    await side.route("**/api/conversations/" + conversationId, route => route.fulfill({ json: { messages: [
      { id: "unsafe-example", role: "assistant", text: '**安全展示** [文档](https://example.test/) <img src="https://example.test/tracker"><a href="javascript:alert(1)">伪链接</a><iframe src="https://example.test/"></iframe>' }
    ] } }));
    await sheet.getByRole("button", { name: "刷新" }).click();
    await sheet.locator("strong").filter({ hasText: "安全展示" }).waitFor();
    assert.equal(await sheet.locator(".thread-markdown img, .thread-markdown iframe, .thread-markdown script").count(), 0);
    assert.deepEqual(await sheet.locator(".thread-markdown a").evaluateAll(links => links.map(a => a.getAttribute("href"))), ["https://example.test/"]);
    await sheet.getByRole("button", { name: "收起（Esc）" }).click();

    // 选中一个接口并关闭详情，核对真正提交给 omem 的内容，不包含其他请求、报错和正文。
    await stock.getByTestId("diag-toggle").click();
    await stock.getByTestId("diag-only").click();
    await side.getByTestId("diag-details").click();
    await side.getByTestId("diag-screenshot").click();
    const upload = side.waitForRequest(req => req.url().endsWith("/api/clips") && req.method() === "POST");
    await side.getByTestId("diag-save-source").click();
    const source = (await upload).postDataJSON();
    assert.equal(source.mode, "source");
    assert.deepEqual(source.images, []);
    assert.deepEqual(source.diagnostic.errors, []);
    assert.equal(source.diagnostic.requests.length, 1);
    const [item] = source.diagnostic.requests;
    assert.ok(item.url.includes("/api/stock"));
    for (const field of ["id", "page", "requestHeaders", "responseHeaders", "requestBody", "responseBody"]) assert.ok(!(field in item));
    await side.locator(".send-result.is-done").waitFor();
    await side.getByRole("button", { name: "恢复全部" }).click();

    // 同一个标签页里同源换页，上一页的请求默认收起。
    await page.goto(`${origin}/e2e/diagnostic-fixture.html`);
    await page.bringToFront();
    await page.waitForTimeout(500);
    await side.bringToFront();
    await side.getByTestId("diag-previous").waitFor({ timeout: 10_000 });
    const previousText = ((await side.getByTestId("diag-previous-toggle").textContent()) ?? "").trim();
    const currentRowsAfterNav = await items.count();
    await side.getByTestId("diag-previous-toggle").click();
    const rowsWithPrevious = await items.count();

    // 切到另一个标签页（没有报错的页面）：列表跟着换成空状态。同一个标签页里同源换页会保留请求，所以开新标签页
    const other = await context.newPage();
    // diagnostic-fixture.html 带了 data: 图标，不会因为 favicon.ico 404 多出一条失败请求；不点按钮就没有报错
    await other.goto(`${origin}/e2e/diagnostic-fixture.html`);
    await other.bringToFront();
    await other.waitForTimeout(500);
    await side.bringToFront();
    const empty = side.locator(".diag-empty h3");
    await empty.waitFor({ timeout: 10_000 });
    const emptyTitle = (await empty.textContent()) ?? "";
    await other.close();
    return {
      badgeBefore,
      badgeAfter,
      rows,
      firstKind,
      firstTimes,
      stackShown,
      snippetMarked,
      rowsAfterRemove,
      undoText,
      rowsAfterUndo,
      askText,
      askRequests: askText.split("### 网络请求")[1] ?? "",
      hasScreenshot: /omem-file:/.test(askText),
      emptyTitle,
      previousText,
      currentRowsAfterNav,
      rowsWithPrevious
    };
  } catch (error) {
    await side.screenshot({ path: "e2e/__screenshots__/diag-failure.png" }).catch(() => undefined);
    const shown = await side.locator(".send-result, .send-hint, [data-testid=diag-page]").allTextContents().catch(() => []);
    throw new Error(`${(error as Error).message}\n侧栏：${shown.join(" | ").slice(0, 2000)}`);
  } finally {
    await side.evaluate(() => chrome.storage.local.remove(["omem.diagnostic.console", "omem.sidepanel.view"])).catch(() => undefined);
    await page.close();
    await side.close();
    omem.stop();
  }
};

export const diagnosticPanelCommands = { runDiagnosticPanelScenario };
