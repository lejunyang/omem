// 不用 CDP 时，Mock、调用栈和居中模拟器的环境脚本都靠内容脚本进入页面。
// 只对用户授权过的站点注册（optional_host_permissions），没授权的站点由 DevTools 面板用 inspectedWindow.eval 补注入。

import { loadDiagnosticConsole } from "../shared/diagnostics/diagnostic-console";

export const PAGE_HOOK_SCRIPT_ID = "omem-page-hook";
export const PAGE_BRIDGE_SCRIPT_ID = "omem-page-bridge";
export const SIMULATOR_ENV_SCRIPT_ID = "omem-simulator-env";

const RUNTIME_BUFFER_ID = "omem-runtime-buffer";
const DIAGNOSTIC_BRIDGE_ID = "omem-diagnostic-bridge";
const DIAGNOSTIC_BRIDGE_FILE = "inject/diagnostic-bridge.js";

export const PAGE_HOOK_FILE = "inject/page-hook.js";
export const PAGE_BRIDGE_FILE = "inject/page-bridge.js";
export const SIMULATOR_ENV_FILE = "inject/simulator-env.js";

/** 只保留网页的匹配模式；<all_urls> 之类的宽泛模式也展开成 http/https 两条，避免把脚本注进 file:// 等页面。 */
export function webOriginPatterns(origins: readonly string[] | undefined): string[] {
  const patterns = new Set<string>();
  for (const origin of origins ?? []) {
    if (origin === "<all_urls>" || origin === "*://*/*") {
      patterns.add("http://*/*");
      patterns.add("https://*/*");
      continue;
    }
    if (/^(https?|\*):\/\//.test(origin)) patterns.add(origin);
  }
  return [...patterns].sort();
}

/** 两种注入共用同一套缓冲和桥。MAIN 的第一个文件决定首次安装的 late 标记。 */
function diagnosticFiles(late: boolean, consoleEnabled: boolean): string[] {
  const files = [late ? "inject/runtime-buffer-late.js" : "inject/runtime-buffer.js"];
  if (consoleEnabled) files.push("inject/runtime-console.js");
  return files;
}

/** 本人打开诊断时，后台借 activeTab 补装在当前主文档；导航中途换页不把注入接到新文档。 */
export async function injectDiagnosticBuffer(tabId: number): Promise<void> {
  const consoleEnabled = await loadDiagnosticConsole();
  const [bridge] = await chrome.scripting.executeScript({
    target: { tabId }, world: "ISOLATED", files: [DIAGNOSTIC_BRIDGE_FILE]
  });
  await chrome.scripting.executeScript({
    target: { tabId, documentIds: [bridge.documentId!] }, world: "MAIN", files: diagnosticFiles(true, consoleEnabled)
  });
}

/** 只管理自己的注册；更新授权和 console 开关时原位改已有脚本，避免两次 API 调用之间漏掉新导航。 */
export async function syncPageHookRegistration(consoleEnabled: boolean): Promise<string[]> {
  const granted = await chrome.permissions.getAll();
  const matches = webOriginPatterns(granted.origins);
  const common = { matches, runAt: "document_start", persistAcrossSessions: true } as const;
  const scripts: chrome.scripting.RegisteredContentScript[] = [
    { ...common, id: SIMULATOR_ENV_SCRIPT_ID, js: [SIMULATOR_ENV_FILE], allFrames: true, world: "MAIN" },
    { ...common, id: RUNTIME_BUFFER_ID, js: diagnosticFiles(false, consoleEnabled), world: "MAIN" },
    { ...common, id: DIAGNOSTIC_BRIDGE_ID, js: [DIAGNOSTIC_BRIDGE_FILE], world: "ISOLATED" },
    // CDP 接管 Mock 时，页面钩子仍采集页面实际收到的响应；助手判定只在非 CDP 任务中激活。
    { ...common, id: PAGE_HOOK_SCRIPT_ID, js: [PAGE_HOOK_FILE], allFrames: true, world: "MAIN" },
    { ...common, id: PAGE_BRIDGE_SCRIPT_ID, js: [PAGE_BRIDGE_FILE], allFrames: true, world: "ISOLATED" }
  ];
  const ownedIds = [PAGE_HOOK_SCRIPT_ID, PAGE_BRIDGE_SCRIPT_ID, SIMULATOR_ENV_SCRIPT_ID, RUNTIME_BUFFER_ID, DIAGNOSTIC_BRIDGE_ID];
  const registered = await chrome.scripting.getRegisteredContentScripts({ ids: ownedIds });
  const desired = matches.length ? scripts : [];
  const removed = registered.filter(old => !desired.some(script => script.id === old.id));
  if (removed.length) await chrome.scripting.unregisterContentScripts({ ids: removed.map(script => script.id) });
  const existing = new Set(registered.map(script => script.id));
  const updates = desired.filter(script => existing.has(script.id));
  if (updates.length) await chrome.scripting.updateContentScripts(updates);
  const added = desired.filter(script => !existing.has(script.id));
  if (added.length) await chrome.scripting.registerContentScripts(added);
  return matches;
}

/** 授权只会给后续文档注册脚本。已有标签页在开始录制、采样或选集时补注入，脚本自身去重。 */
export async function injectPageBridge(tabId: number) {
  const target = { tabId, allFrames: true };
  await chrome.scripting.executeScript({ target, world: "MAIN", files: [PAGE_HOOK_FILE] });
  await chrome.scripting.executeScript({ target, world: "ISOLATED", files: [PAGE_BRIDGE_FILE] });
}
