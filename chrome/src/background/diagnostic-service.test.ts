import { afterEach, expect, it, vi } from "vitest";
import { createDiagnosticService } from "./diagnostic-service.ts";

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
    ok: true, summary: { errorCount: 0, failedRequestCount: 0, late: true, missingPermissions: ["失败请求需要授权这个站点"] }
  });
  run.mockRejectedValueOnce(new Error("missing activeTab"));
  expect(await service.handleMessage({ type: "omem-diag:summary", tabId: 1 }, sender)).toMatchObject({
    ok: true, summary: { missingPermissions: ["失败请求需要授权这个站点", "读取页面报错需要点击扩展图标或授权这个站点"] }
  });
  const page = await service.handleMessage({ type: "omem-diag:snapshot", tabId: 2 }, { url: "https://sample.test/" });
  expect(page).toMatchObject({ ok: false });
  expect(run).toHaveBeenCalledTimes(2);
});
