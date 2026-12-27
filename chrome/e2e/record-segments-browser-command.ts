import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrowserContext } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { ImportRequest } from "../src/shared/recording/recording";
import { extensionPage, readStore } from "./record-browser-commands";
import { fillRecording } from "./record-steps";
import { waitCondition } from "./wait-condition";

type Sent = { index: number; count: number; name: string; organize: boolean; demo?: string; key?: string };

/** 真扩展、临时录制库和本机假服务。第二段第一次失败，随后可按测试指令延迟回执。 */
export const runLongRecording: BrowserCommand<[string], void> = async (ctx, origin) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const sent: Sent[] = [];
  let release: (() => void) | undefined;
  let delay = false, fail = true, demo = false;
  const reply = (res: ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    if (req.url === "/api/me") return reply(res, { id: req.headers.authorization === "Bearer om_member" ? "guest" : "owner", name: "小林", writes: null });
    if (req.url === "/api/demos") return reply(res, { current: demo ? { id: "demo-1", goal: "核对订单", startedAt: new Date().toISOString() } : null });
    if (req.url !== "/api/remote/recordings/import") return reply(res, []);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as ImportRequest;
    const index = body.segment?.index ?? 0;
    sent.push({ index, count: body.steps.length, name: body.goal, organize: body.organize, demo: body.demoId, key: body.segment?.key });
    if (index === 2 && fail) { fail = false; return reply(res, { error: "请稍后重试" }, 503); }
    const done = () => reply(res, { recording: { id: `rec-sample-${sent.length}`, summary: {} }, conversationId: null });
    if (delay) { delay = false; release = done; }
    else done();
  });
  const ext = await extensionPage(context);
  const side = await context.newPage();
  const page = await context.newPage();
  for (const tab of [ext, side, page]) tab.setDefaultTimeout(12_000);
  const keys = ["omem.connections", "omem.connection.active", "omem.sidepanel.view", "omem.record.overlay", "omem.cdpMode"];
  const saved = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await ext.evaluate(async url => {
      await chrome.runtime.sendMessage({ type: "omem-record:discard" });
      await chrome.storage.local.set({
        "omem.connections": ["owner", "member"].map(id => ({ id, name: id, kind: "local", url, token: "om_" + id, createdAt: 1 })),
        "omem.connection.active": "owner", "omem.sidepanel.view": "record", "omem.record.overlay": { bar: true, frame: true }, "omem.cdpMode": "off"
      });
    }, url);
    await page.goto(origin + "/e2e/record-fixture.html?long=1");
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(tab => tab.url === url)!.id!, page.url());
    const command = async (op: string) => {
      const result = await ext.evaluate(({ op, tabId }) => chrome.runtime.sendMessage({
        type: "omem-record:" + op, tabId, goal: "核对订单", note: "核对完成", element: null
      }), { op, tabId });
      assert.equal(result?.ok, true);
    };
    const fill = async (count: number) => {
      await fillRecording(ext, tabId, count - 1);
      await command("mark");
      await side.getByTestId("record-counts").locator("b").first().filter({ hasText: new RegExp(`^${count}$`) }).waitFor();
    };
    const select = (id: string) => ext.evaluate(id => chrome.storage.local.set({ "omem.connection.active": id }), id);
    const save = side.getByTestId("record-save-parts");
    const actions = side.getByTestId("record-part-actions");
    await side.setViewportSize({ width: 390, height: 845 });
    await side.goto(ext.url().replace("popup.html", "sidepanel.html"));
    await side.getByTestId("record-start").waitFor();
    await command("start");
    await fill(900);
    await side.getByTestId("record-limit").getByText(/还能记 100 步/).waitFor();
    await page.locator("omem-record-root .rec-limit").filter({ hasText: "还能记 100 步" }).waitFor();
    await fill(1000);
    await command("stop");
    await side.getByTestId("record-organize").waitFor();
    assert.equal(sent.length, 0);
    await side.getByTestId("record-save").click();
    await side.getByTestId("record-upload-result").filter({ hasText: "已保存到" }).waitFor();
    assert.deepEqual(sent.map(s => [s.index, s.count, s.organize]), [[0, 1000, false]]);
    assert.equal((await readStore(ext, "steps")).length, 0);

    await command("start");
    await fill(1001);
    await command("stop");
    await save.waitFor();
    assert.equal(await side.getByTestId("record-organize").count(), 0);
    assert.equal(await side.getByTestId("record-part").count(), 2);
    assert.match(await side.getByTestId("record-part").nth(1).innerText(), /第 1001 步/);
    // 后台已删掉第一步，侧栏还没收到 300 毫秒后合并发来的通知。这时点旧预览也不能上传。
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:delete-step", id: "example-000001" }));
    await side.evaluate(() => document.querySelector<HTMLButtonElement>("[data-testid=record-save-parts]")?.click());
    await side.getByTestId("record-save").waitFor();
    assert.equal(sent.length, 1);
    await side.getByTestId("record-resume").click();
    await side.getByTestId("record-stop").waitFor();
    await fill(1001);
    await command("stop");
    await save.waitFor();
    await select("member");
    await actions.getByText("只有 omem 的本人能上传录制").waitFor();
    assert.equal(await save.isDisabled(), true);
    assert.equal(sent.length, 1);
    await select("owner");
    const goal = side.getByRole("textbox", { name: "要教助手做什么" });
    await goal.fill("核对退款");
    await goal.blur();
    await side.getByTestId("record-part").first().filter({ hasText: "第 1 段 · 核对退款" }).waitFor();
    await save.click();
    await actions.getByText(/第 2 段未确认保存/).waitFor();
    assert.equal((await readStore(ext, "steps")).length, 1001);
    await side.reload();
    await side.locator(".rec-part-saved").waitFor();
    assert.equal(await goal.inputValue(), "核对退款");
    await side.getByTestId("record-resume").click();
    await side.getByTestId("record-stop").waitFor();
    await fill(2001);
    await command("stop");
    await side.getByTestId("record-part").nth(2).waitFor();
    await side.locator(".rec-part-saved").waitFor();
    // 切换账号时旧回执可留给原账号，但不能向新账号发送下一段。
    delay = true;
    await save.click();
    await waitCondition(() => !!release);
    await select("member");
    await side.locator(".omem-chip-name").filter({ hasText: "member" }).waitFor();
    await actions.getByText("只有 omem 的本人能上传录制").waitFor();
    release!(); release = undefined;
    await waitCondition(async () => (await readStore(ext, "session")).includes("rec-sample-4"));
    assert.equal(sent.length, 4);
    await select("owner");
    await side.locator(".rec-part-saved").nth(1).waitFor();
    await save.click();
    await actions.getByText(/全部 3 段已保存/).waitFor();
    assert.deepEqual(sent.slice(1).map(s => [s.index, s.count, s.organize]), [[1, 1000, false], [2, 1, false], [2, 1000, false], [3, 1, false]]);
    assert.notEqual(sent[2].key, sent[3].key);
    assert.equal((await readStore(ext, "steps")).length, 2001);

    // 在演示中明确点击才记进演示，原连接单独保存的回执不混用。
    demo = true;
    // 仅保留截图引用，模拟本地缺图。预览列明数量，取消确认后不发送任何一段。
    await ext.evaluate(() => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open("omem-record");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction("steps", "readwrite");
        const steps = tx.objectStore("steps");
        const get = steps.get("example-000002");
        get.onsuccess = () => steps.put({ ...get.result, screenshot: get.result.id });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    }));
    await side.reload();
    await save.filter({ hasText: "分段记进演示" }).waitFor();
    await side.getByTestId("record-part").first().getByText(/1 张截图/).waitFor();
    await save.click();
    await side.getByTestId("ui-dialog-cancel").click();
    assert.equal(sent.length, 5);
    await save.click();
    await side.getByTestId("ui-dialog-ok").click();
    await actions.getByText(/全部 3 段已记进演示/).waitFor();
    assert.deepEqual(sent.slice(5).map(s => [s.index, s.demo, s.organize]), [[1, "demo-1", false], [2, "demo-1", false], [3, "demo-1", false]]);
    await side.getByTestId("record-discard").click();
    await side.getByTestId("ui-dialog-ok").click();
    await side.getByTestId("record-start").waitFor();
    assert.equal((await readStore(ext, "session")).length, 0);

    // 单份回执到达前旧录制已被另一窗口放弃。清理只能针对原来提交的版本。
    demo = false;
    await side.reload();
    await command("start");
    await fill(2);
    await command("stop");
    delay = true;
    await side.getByTestId("record-save").click();
    await waitCondition(() => !!release);
    await command("discard");
    await command("start");
    await fill(3);
    release!(); release = undefined;
    await side.getByText("录制已变化，保留当前内容。").waitFor();
    assert.equal((await readStore(ext, "steps")).length, 3);
    await side.getByTestId("record-stop").waitFor();
  } finally {
    release?.();
    await ext.evaluate(async ({ keys, saved }) => {
      await chrome.runtime.sendMessage({ type: "omem-record:discard" });
      await chrome.storage.local.remove(keys);
      await chrome.storage.local.set(saved);
    }, { keys, saved }).catch(() => undefined);
    await Promise.allSettled([ext.close(), side.close(), page.close()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
};
