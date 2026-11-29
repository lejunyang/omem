import { afterEach, expect, it, vi } from "vitest";
import { captureVisible } from "./capture-visible.ts";
import { createDiagnosticService } from "./diagnostic-service.ts";

vi.mock("./capture-visible.ts", () => ({ captureVisible: vi.fn(async () => "data:image/png;base64,eA==") }));

afterEach(() => vi.unstubAllGlobals());

it("未授权站点的摘要说明权限，可借 activeTab 读到之后的页面报错", async () => {
  const sender = { url: "chrome-extension://sample/sidepanel.html" };
  const run = vi.fn().mockResolvedValue([{ documentId: "sample-doc", result: '{"errors":[],"late":true}' }]);
  vi.stubGlobal("chrome", {
    runtime: { getURL: () => "chrome-extension://sample/" },
    permissions: { contains: async () => false },
    scripting: { executeScript: run },
    tabs: { get: async () => ({ id: 1, url: "https://sample.test/" }) },
    storage: { session: { get: async () => ({}) } }
  });
  const service = createDiagnosticService();
  expect(await service.handleMessage({ type: "omem-diag:summary", tabId: 1 }, sender)).toMatchObject({
    ok: true, summary: { errorCount: 0, failedRequestCount: 0, late: true, siteGranted: false, missingPermissions: ["失败请求需要授权这个站点"] }
  });
  run.mockRejectedValueOnce(new Error("missing activeTab"));
  expect(await service.handleMessage({ type: "omem-diag:summary", tabId: 1 }, sender)).toMatchObject({
    ok: true, summary: { missingPermissions: ["失败请求需要授权这个站点", "读取页面报错需要点击扩展图标或授权这个站点"] }
  });
  const page = await service.handleMessage({ type: "omem-diag:snapshot", tabId: 2 }, { url: "https://sample.test/" });
  expect(page).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(2);
});

it("侧边栏列条目时取快照不截图，发送时才截；摘要报站点已授权", async () => {
  const sender = { url: "chrome-extension://sample/sidepanel.html" };
  const run = vi.fn(async (injection: { func: () => unknown }) => {
    if (injection.func.name === "dumpBuffer") return [{ documentId: "doc", result: '{"errors":[],"late":false}' }];
    if (injection.func.name === "pageInfo") return [{ documentId: "doc", result: { page: { title: "项目 A", userAgent: "ua", viewport: { width: 800, height: 600 } }, storageKeys: { local: [], session: [] } } }];
    return [{ documentId: "doc", result: true }];
  });
  const tab = { id: 1, windowId: 2, active: true, url: "https://sample.test/" };
  vi.stubGlobal("chrome", {
    runtime: { getURL: () => "chrome-extension://sample/" },
    permissions: { contains: async () => true },
    scripting: { executeScript: run },
    tabs: { get: async () => tab },
    storage: { session: { get: async () => ({}) } }
  });
  const service = createDiagnosticService();
  const listed = await service.handleMessage({ type: "omem-diag:snapshot", tabId: 1, screenshot: false }, sender);
  expect(listed).toMatchObject({ ok: true, summary: { siteGranted: true, missingPermissions: [] } });
  expect(listed && "snapshot" in listed && listed.snapshot?.screenshot).toBeFalsy();
  expect(captureVisible).not.toHaveBeenCalled();
  const sent = await service.handleMessage({ type: "omem-diag:snapshot", tabId: 1 }, sender);
  expect(sent && "snapshot" in sent && sent.snapshot?.screenshot).toBe("data:image/png;base64,eA==");
});
