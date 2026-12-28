import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { callTool, contextToolNames, type ToolContext } from "../../../../src/agents/tools.ts";
import { loadRole } from "../../../../src/kernel/agent/run/runner.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { browserBridge, type BrowserTask } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import { setToolResolverForTests } from "../../../../src/core/tools.ts";
import { testApp } from "../../../helpers.ts";

const info = { browserId: "desk", name: "Chrome", version: "1", sites: ["*.example.test"],
  capabilities: ["tabs", "read", "act", "fetch"].map(k => "bridge-v1:" + k) };
async function fixture() {
  const app = await testApp();
  await run(app.db, "insert into runs(id,kind,status,title,input,created_at) values('turn','ask','running','','{}',?)", new Date().toISOString());
  const ctx: ToolContext = { userId: "owner", app, runId: "turn", actor: "agent", role: "assistant", spaceId: "personal", tools: null, spaces: null,
    browser: { id: "desk", tabId: 42, url: "https://shop.example.test/orders", title: "订单" } };
  const bridge = browserBridge(app, "owner");
  const invoke = (name: string, args: unknown = {}) => callTool(ctx, name, args);
  return { app, bridge, ctx, invoke };
}
async function reportCurrentTab(bridge: ReturnType<typeof browserBridge>, url = "https://shop.example.test/orders") {
  const [discovery] = (await bridge.poll("desk", false)).tasks;
  expect(discovery.kind).toBe("tabs");
  await bridge.result(discovery.taskId, { ok: true, result: { tabs: [{ tabId: 42, title: "当前页", url, active: true }] } });
}
it("新动作通过 browser_act 工具入口完整送到扩展任务", async () => {
  const { app, invoke, bridge } = await fixture();
  bridge.hello(info);
  mkdirSync(app.filesDir, { recursive: true });
  const sampleFile = join(app.filesDir, "sample.csv");
  writeFileSync(sampleFile, "sample-file-content");
  const steps = [
    { id: "hover", action: "hover", locator: { text: "菜单" } },
    { id: "double", action: "double_click", point: { x: 20.5, y: 40 } },
    { id: "right", action: "right_click", locator: { css: "#row" } },
    { id: "scroll", action: "scroll", value: "0,480" },
    { id: "drag", action: "drag", point: { x: 20, y: 40 }, to: { offset: { x: -10, y: 30 } }, mode: "pointer" },
    { id: "upload", action: "upload", files: [{ ref: sampleFile, name: "示例.csv" }] },
  ];
  const result = invoke("browser_act", { steps });
  await reportCurrentTab(bridge);
  const task = (await bridge.poll("desk", true)).tasks[0]! as BrowserTask;
  expect(task).toMatchObject({ kind: "act", tabId: 42, args: { steps } });
  expect(task.args.steps).toEqual([...steps.slice(0, -1), {
    ...steps.at(-1), files: [{ ref: sampleFile, name: "示例.csv", type: "text/csv", size: 19,
      url: expect.stringMatching(/^\/api\/browser\/bridge\/files\/[a-zA-Z0-9_-]+$/) }],
  }]);
  await bridge.result(task.taskId, { ok: true, result: { steps: steps.map(s => ({ id: s.id, ok: true })) } });
  expect((await result).isError).not.toBe(true);
});
it("browser_act 在派任务前拒绝互斥定位、非法终点、文件和滚动值", async () => {
  const { invoke, bridge } = await fixture();
  bridge.hello(info);
  for (const step of [
    { action: "hover" },
    { action: "double_click", locator: { css: "#row" }, point: { x: 1, y: 2 } },
    { action: "fill", point: { x: 1, y: 2 }, value: "内容" },
    { action: "drag", locator: { css: "#row" }, to: {} },
    { action: "drag", locator: { css: "#row" }, to: { point: { x: 1, y: 2 } }, mode: "native" },
    { action: "upload", files: [] },
    { action: "upload", files: [{ ref: "x".repeat(501) }] },
    { action: "scroll", value: "left" },
  ]) expect((await invoke("browser_act", { steps: [{ id: "invalid", ...step }] })).isError).toBe(true);
  const abort = new AbortController();
  const pending = bridge.poll("desk", false, abort.signal);
  abort.abort();
  expect((await pending).tasks).toEqual([]);
});
it("四个工具经真实工具入口交给扩展，默认对准提问的标签页，结果标成外来材料", async () => {
  const { invoke, bridge } = await fixture();
  bridge.hello(info);
  const tabs = invoke("browser_tabs");
  const list = (await bridge.poll("desk", false)).tasks[0]!;
  await bridge.result(list.taskId, { ok: true, result: { tabs: [
    { tabId: 42, title: "订单", active: true, url: "https://shop.example.test/orders" },
    { tabId: 3, title: "私人页", active: false, url: "https://other.test/" },
  ] } });
  const listed = await tabs;
  expect(listed.text).toContain("订单");
  expect(listed.text).not.toContain("私人页");
  const read = invoke("browser_read", { start: 50, selectors: { total: ".total" }, screenshot: true });
  await reportCurrentTab(bridge);
  const page = (await bridge.poll("desk", false)).tasks[0]!;
  expect(page).toMatchObject({ kind: "read", tabId: 42, args: { start: 50, origin: "https://shop.example.test" } });
  await bridge.result(page.taskId, { ok: true, result: { text: "页面正文", data: { total: 3 }, screenshot: "YWJj" } });
  expect(await read).toMatchObject({ text: expect.stringContaining("外来材料"), image: { data: "YWJj", mimeType: "image/png" } });
  const act = invoke("browser_act", { steps: [{ id: "next", description: "下一页", action: "click", locator: { text: "下一页" } }] });
  await reportCurrentTab(bridge);
  const step = (await bridge.poll("desk", true)).tasks[0]!;
  expect(step).toMatchObject({ kind: "act", tabId: 42, args: { steps: [{ id: "next" }] } });
  await bridge.result(step.taskId, { ok: false, result: { steps: [], stoppedAt: "next", reason: "ambiguous", candidates: ["下一页"] } });
  expect((await act).text).toContain("ambiguous");
  const fetch = invoke("browser_fetch", { method: "POST", path: "/query", headers: { accept: "application/json" } });
  await reportCurrentTab(bridge);
  const req = (await bridge.poll("desk", true)).tasks[0]!;
  expect(req).toMatchObject({ kind: "fetch", tabId: 42, args: { method: "POST", path: "/query" } });
  await bridge.result(req.taskId, { ok: true, result: { status: 200, text: "响应正文" } });
  expect((await fetch).text).toContain("响应正文");
});
it("扩展离线时，装了 aad 就指向 desktop-control，没装不提", async () => {
  const { invoke } = await fixture();
  try {
    setToolResolverForTests(name => name === "aad" ? ["aad"] : null);
    for (const name of ["browser_tabs", "browser_read"]) expect((await invoke(name)).text).toContain("desktop-control");
    setToolResolverForTests(() => null);
    expect((await invoke("browser_tabs")).text).not.toContain("desktop-control");
  } finally { setToolResolverForTests(null); }
});
it("离线、旧扩展、越站和跨源的调用都有可操作的反馈", async () => {
  const { bridge, invoke } = await fixture();
  expect((await invoke("browser_tabs")).text).toContain("打开 Chrome");
  bridge.hello({ ...info, capabilities: [] });
  expect((await invoke("browser_read")).text).toContain("更新 Chrome");
  bridge.hello(info);
  expect((await invoke("browser_read", { url: "https://outside.test/" })).text).toContain("站点名单");
  expect((await invoke("browser_fetch", { url: "https://shop.example.test", path: "//other.test/path" })).text).toContain("同源");
  expect((await invoke("browser_fetch", { path: "/", headers: { cookie: "x" } })).isError).toBe(true);
  expect((await invoke("browser_fetch", { url: "https://tenant.larkoffice.com", path: "/" })).text).toContain("站点名单");
  const steps = [{ id: "go", action: "navigate", description: "打开网页", value: "https://tenant.larkoffice.com/" }];
  const act = invoke("browser_act", { steps });
  await reportCurrentTab(bridge);
  expect((await act).text).toContain("站点名单");
});
it("主助手按连接权限获得浏览器工具，材料整理角色没有这些工具", async () => {
  const { app, ctx } = await fixture();
  const member = { ...ctx, userId: (await createUser(app, { name: "成员" })).id };
  for (const name of ["browser_tabs", "browser_read", "browser_act", "browser_fetch", "browser_wait"]) {
    expect(loadRole("assistant", app).tools).toContain(name);
    expect(loadRole("ingest", app).tools).not.toContain(name);
    expect((await contextToolNames(member)).has(name)).toBe(false);
    expect(await callTool(member, name, {})).toMatchObject({ isError: true, deniedCapability: "browser.view" });
  }
});
it("显式选择别的标签页时先确认所在站点，成功的步骤按 id 返回", async () => {
  const { bridge, invoke } = await fixture();
  bridge.hello(info);
  const steps = [{ id: "choose", description: "选择类别", action: "select_option", value: "A", locator: { css: "#category" },
    expect: { appears: { text: "已选择" } } }];
  const result = invoke("browser_act", { tabId: 8, steps });
  const [discovery] = (await bridge.poll("desk", true)).tasks;
  expect(discovery!.kind).toBe("tabs");
  await bridge.result(discovery!.taskId, { ok: true, result: { tabs: [{ tabId: 8, title: "分类", url: "https://shop.example.test/filter", active: true }] } });
  const [action] = (await bridge.poll("desk", true)).tasks;
  expect(action).toMatchObject({ tabId: 8, kind: "act", args: { steps } });
  await bridge.result(action!.taskId, { ok: true, result: { steps: [{ id: "choose", ok: true }] } });
  expect((await result).text).toContain('"id":"choose","ok":true');
});

it("提问页跳转后默认读取和同源请求都使用原标签页的新站点", async () => {
  const { bridge, invoke } = await fixture();
  bridge.hello({ ...info, sites: [...info.sites, "tenant.larkoffice.com"] });
  const next = "https://tenant.larkoffice.com/today";
  const navigate = invoke("browser_act", { steps: [{ id: "open", description: "打开报表", action: "navigate", value: next }] });
  await reportCurrentTab(bridge);
  const [action] = (await bridge.poll("desk", true)).tasks;
  expect(action).toMatchObject({ kind: "act", tabId: 42, args: { origin: "https://shop.example.test" } });
  await bridge.result(action.taskId, { ok: true, result: { steps: [{ id: "open", ok: true }] } });
  expect((await navigate).text).toContain('"ok":true');

  for (const kind of ["read", "fetch"]) {
    const reading = invoke("browser_" + kind, kind === "fetch" ? { path: "/summary" } : {});
    await reportCurrentTab(bridge, next);
    const [task] = (await bridge.poll("desk", true)).tasks;
    expect(task).toMatchObject({ kind, tabId: 42, args: { origin: "https://tenant.larkoffice.com" } });
    await bridge.result(task.taskId, { ok: true, result: { text: "当前报表" } });
    expect((await reading).text).toContain("当前报表");
  }

  const outside = invoke("browser_read");
  await reportCurrentTab(bridge, "https://outside.test/");
  expect((await outside).text).toContain("站点不在名单里");
});

it("只有浏览器上下文时默认列这台，显式参数可换浏览器，不猜标签页", async () => {
  const { bridge, invoke, ctx, app } = await fixture();
  ctx.browser = { id: "desk", url: "https://shop.example.test/orders", title: "订单" };
  bridge.hello(info);
  bridge.hello({ ...info, browserId: "other" });
  const tabs = invoke("browser_tabs");
  const first = (await bridge.poll("desk", false)).tasks[0]!;
  await bridge.result(first.taskId, { ok: true, result: { tabs: [{ tabId: 42, title: "订单", url: ctx.browser.url, active: true }] } });
  expect((await tabs).text).toContain('"browserId":"desk"');
  expect((await tabs).text).not.toContain('"browserId":"other"');
  expect((await invoke("browser_read")).text).toContain("选择标签页");
  const other = invoke("browser_tabs", { browserId: "other" });
  const task = (await bridge.poll("other", false)).tasks[0]!;
  await bridge.result(task.taskId, { ok: true, result: { tabs: [] } });
  expect((await other).text).toContain('"browserId":"other"');
  app.db.close();
});
