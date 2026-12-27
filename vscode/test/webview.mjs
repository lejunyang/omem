// The same webview, content policy and fictional host used for the documentation screenshot.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { vscodeChat } from "../../scripts/doc-screens-vscode.ts";

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
try {
  const page = await browser.newPage({ viewport: { width: 290, height: 680 }, colorScheme: "dark" });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await vscodeChat(page, true);
  await page.evaluate(() => {
    window.actions = [];
    window.addEventListener("editor-action", e => window.actions.push(e.detail));
  });
  const post = data => page.evaluate(data => window.dispatchEvent(new MessageEvent("message", { data })), { epoch: 1, ...data });
  const actions = () => page.evaluate(() => window.actions.map(a => a.type));
  const input = page.locator("textarea");

  await page.locator("#explain").click();
  assert.ok((await actions()).includes("selection"));
  await post({ type: "draft", text: "", items: [{ name: "refund.ts:1", kind: "snippet", text: "return amount;" }] });
  assert.match(await input.inputValue(), /解释/); // A late context update must not erase the suggested question.
  await page.locator(".chip .preview").click();
  assert.match(await page.locator("dialog").innerText(), /return amount/);
  await page.keyboard.press("Escape");

  await input.fill("");
  await input.press("@");
  await input.press("/");
  assert.deepEqual((await actions()).slice(-2), ["file", "slash"]);
  await input.fill("这段代码");
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  await input.press("Shift+Enter");
  assert.equal(await input.inputValue(), "这段代码\n");
  assert.ok(!(await actions()).includes("send"));
  await page.evaluate(() => {
    for (const type of ["drop", "paste"]) {
      const dt = new DataTransfer();
      dt.items.add(new File(["x"], "截图.png", { type: "image/png" }));
      document.dispatchEvent(type === "drop" ? new DragEvent(type, { dataTransfer: dt }) : new ClipboardEvent(type, { clipboardData: dt }));
    }
  });
  await page.waitForFunction(() => window.actions.filter(a => a.type === "drop" && a.bytes.byteLength === 1).length === 2);
  await input.press("Enter");
  assert.equal((await actions()).at(-1), "send");

  const message = { id: "a", role: "user", text: "继续上个问题" };
  const conversation = { type: "state", id: "c", messages: [message], text: "", items: [], history: [], editor: {} };
  const live = { id: "r", text: "第一段", tools: ["读取文件"], phase: "正在回答" };
  await post({ ...conversation, live });
  await post({ type: "live", live: { ...live, text: "第一段和第二段" } });
  assert.match(await page.locator("#live").innerText(), /第二段/);
  await page.locator("#submit").click();
  assert.equal((await actions()).at(-1), "stop");
  const unsafe = '<img src=x onerror=alert(1)> [执行](command:omem.delegate)';
  await post({ ...conversation, messages: [message, { id: "b", role: "assistant", text: unsafe + "\n```ts\nconst value = 1;\n```" }] });
  assert.equal(await page.locator("#live").innerText(), "");
  assert.equal(await page.locator("#messages img,#messages a").count(), 0);
  assert.ok((await page.locator("#messages").innerText()).includes(unsafe));
  await page.locator(".block .copy").click();
  assert.equal(await page.evaluate(() => window.actions.at(-1).text), "const value = 1;");
  await post({ ...conversation, earlier: true, messages: [{ role: "assistant", text: "| 文件 | 说明 |\n| --- | --- |\n| refund.ts | 金额 |" }] });
  assert.equal(await page.locator("table td").last().innerText(), "金额");
  await page.locator("#earlier").click();
  assert.equal((await actions()).at(-1), "earlier");
  await post({ type: "offline", epoch: 2 });
  await post(conversation);
  assert.equal(await input.isDisabled(), true);
  assert.equal(await page.locator("#messages").innerText(), "");
  assert.deepEqual(errors, []);
  console.log("侧栏输入、预览、附件、流式回答、复制、切换连接通过");
} finally {
  await browser.close();
}
