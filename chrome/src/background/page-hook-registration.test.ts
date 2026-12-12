import { afterEach, describe, expect, it, vi } from "vitest";
import { injectDiagnosticBuffer, syncPageHookRegistration } from "./page-hook-registration";
import { DIAGNOSTIC_CONSOLE_STORAGE_KEY } from "../shared/diagnostics/diagnostic-console";

type Script = chrome.scripting.RegisteredContentScript;

/** 用 API 支持的 id 过滤模拟 Chrome，包含另一项功能注册的脚本。 */
function setup(origins: string[], consoleSetting?: unknown) {
  const scripts = new Map<string, Script>([["other", { id: "other", matches: ["https://other.example/*"] }]]);
  const executeScript = vi.fn().mockResolvedValue([{ documentId: "first-document" }]);
  vi.stubGlobal("chrome", {
    runtime: {},
    permissions: { getAll: async () => ({ origins }) },
    storage: { local: { get: async () => ({ [DIAGNOSTIC_CONSOLE_STORAGE_KEY]: consoleSetting }) } },
    scripting: {
      getRegisteredContentScripts: async ({ ids }: { ids: string[] }) => [...scripts.values()].filter(s => ids.includes(s.id)),
      registerContentScripts: async (items: Script[]) => items.forEach(s => scripts.set(s.id, s)),
      updateContentScripts: async (items: Script[]) => items.forEach(s => scripts.set(s.id, s)),
      unregisterContentScripts: async ({ ids }: { ids: string[] }) => ids.forEach(id => scripts.delete(id)),
      executeScript
    }
  });
  return { scripts, executeScript };
}

afterEach(() => vi.unstubAllGlobals());

describe("页面诊断脚本注册", () => {
  it("只在授权网页注册，切换 console 时保留采样钩子和桥，撤权后移除", async () => {
    const origins = ["https://shop.example/*", "file:///*"];
    const { scripts } = setup(origins);
    await syncPageHookRegistration(false);
    expect(scripts.has("omem-page-hook")).toBe(true);
    expect(scripts.get("omem-runtime-buffer")).toMatchObject({
      world: "MAIN", runAt: "document_start", js: ["inject/runtime-buffer.js"], matches: [origins[0]]
    });
    expect(scripts.get("omem-diagnostic-bridge")).toMatchObject({
      world: "ISOLATED", runAt: "document_start", js: ["inject/diagnostic-bridge.js"], matches: [origins[0]]
    });
    await syncPageHookRegistration(true);
    expect(scripts.has("omem-page-hook")).toBe(true);
    expect(scripts.has("omem-page-bridge")).toBe(true);
    expect(scripts.has("omem-diagnostic-bridge")).toBe(true);
    expect(scripts.get("omem-runtime-buffer")?.js).toEqual(["inject/runtime-buffer.js", "inject/runtime-console.js"]);
    origins.shift();
    await syncPageHookRegistration(true);
    expect([...scripts.keys()]).toEqual(["other"]);
  });

  it.each([[undefined, false], ["on", false], [true, true]])("activeTab 现注入复用桥并遵循 local 设置 %s", async (value, enabled) => {
    const { executeScript } = setup([], value);
    await injectDiagnosticBuffer(7);
    expect(executeScript.mock.calls).toEqual([
      [{ target: { tabId: 7 }, world: "ISOLATED", files: ["inject/diagnostic-bridge.js"] }],
      [{ target: { tabId: 7, documentIds: ["first-document"] }, world: "MAIN", files: enabled
        ? ["inject/runtime-buffer-late.js", "inject/runtime-console.js"] : ["inject/runtime-buffer-late.js"] }]
    ]);
  });
});
