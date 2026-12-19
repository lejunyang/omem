import { injectDiagnosticBuffer } from "../page-hook-registration.ts";
import {
  DIAGNOSTIC_CHANGED, DIAGNOSTIC_CONSOLE_CHANGED, type ClipDiagnostic, type DiagnosticConsoleChanged, type DiagnosticConsoleResponse, type DiagnosticMessage, type DiagnosticResponse
} from "../../shared/diagnostics/diagnostic-messages.ts";
import { DIAGNOSTIC_CONSOLE_STORAGE_KEY, loadDiagnosticConsole } from "../../shared/diagnostics/diagnostic-console.ts";
import { isFailedRequest, parseBuffer, redactDiagnosticText } from "../../shared/diagnostics/diagnostic-data.ts";
import { redactUrl } from "../../shared/diagnostics/diagnostic-network.ts";
import { captureVisible } from "../capture-visible.ts";
import { createDiagnosticRequests } from "./diagnostic-requests.ts";
import { addSnippets } from "./diagnostic-snippets.ts";

/** MAIN 只允许交回限长字符串。页面返回的对象、字段和片段均不作为扩展指令。 */
function dumpBuffer() {
  const buffer = (window as unknown as { __omemRuntimeBuffer?: { dump(): unknown } }).__omemRuntimeBuffer;
  if (!buffer) return null;
  const json = buffer.dump();
  return typeof json === "string" && json.length <= 2_000_000 ? json : "";
}

/** 在隔离世界枚举键名。某些页面禁了存储，照样能看该页的其余材料。 */
function pageInfo() {
  function keys(name: "localStorage" | "sessionStorage"): string[] {
    const result: string[] = [];
    try {
      const area = window[name];
      const count = Math.min(area.length, 200);
      for (let i = 0; i < count; i++) {
        const key = area.key(i);
        if (key !== null) result.push(key.slice(0, 128));
      }
    } catch { /* 存储不可读 */ }
    return result;
  }
  return {
    page: { title: document.title.slice(0, 200), userAgent: navigator.userAgent.slice(0, 512), viewport: { width: innerWidth, height: innerHeight } },
    storageKeys: { local: keys("localStorage"), session: keys("sessionStorage") }
  };
}

export function createDiagnosticService() {
  const timers = new Set<number>();
  function changed(tabId: number) {
    if (timers.has(tabId)) return;
    timers.add(tabId);
    setTimeout(() => {
      timers.delete(tabId);
      void chrome.runtime.sendMessage({ type: DIAGNOSTIC_CHANGED, tabId }).catch(() => undefined);
    }, 300);
  }
  const requests = createDiagnosticRequests(changed);

  async function handleMessage(message: DiagnosticMessage, sender: chrome.runtime.MessageSender): Promise<DiagnosticResponse | DiagnosticConsoleResponse | void> {
    if (message.type === "omem-diag:page-changed") {
      if (sender.tab?.id !== undefined && sender.frameId === 0) changed(sender.tab.id);
      return;
    }
    if (message.type === "omem-diag:body") return requests.takeBody(sender, message.json);
    // 诊断桥自己读不了 storage.local（只对扩展页面开放，见 storage-access.ts），由后台代读。只是一个开关，谁问都可以答。
    if (message.type === "omem-diag:console") return { ok: true, enabled: await loadDiagnosticConsole() };
    // 只有扩展自己的页面能发起诊断，网页桥只能通知数字变了。
    if (!sender.url?.startsWith(chrome.runtime.getURL(""))) return { ok: false, error: "请从扩展里打开诊断。" };
    const tab = message.tabId === undefined ? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0] : await chrome.tabs.get(message.tabId);
    if (tab?.id === undefined || !tab.url || !/^https?:\/\//.test(tab.url)) return { ok: false, error: "先切到要诊断的网页。" };
    const tabId = tab.id;
    const target = { tabId };
    const url = new URL(tab.url);
    const granted = await chrome.permissions.contains({ origins: [url.protocol + "//" + url.hostname + "/*"] });
    const missingPermissions: string[] = granted ? [] : ["记录接口请求需要授权这个站点"];
    const rows = granted ? await requests.read(tabId, tab.url) : [];
    let page: chrome.scripting.InjectionResult<string | null> | undefined;
    try {
      [page] = await chrome.scripting.executeScript({ target, world: "MAIN", func: dumpBuffer });
      if (page.result === null) {
        await injectDiagnosticBuffer(tabId);
        [page] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [page.documentId] }, world: "MAIN", func: dumpBuffer });
      }
    } catch {
      missingPermissions.push("读取页面报错需要点击扩展图标或授权这个站点");
    }
    const buffer = parseBuffer(page?.result);
    if (page?.result != null && !buffer) return { ok: false, error: "页面报错缓冲格式不正确，请刷新页面后再试。" };
    const errors = buffer?.errors ?? [];
    const summary = { tabId, errorCount: errors.length, requestCount: rows.length, failedRequestCount: rows.filter(isFailedRequest).length,
      late: buffer?.late ?? false, siteGranted: granted, missingPermissions };
    if (message.type === "omem-diag:summary") return { ok: true, summary };
    if (!page || !buffer) return { ok: false, error: missingPermissions.join("。") };
    const [{ result: info }] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [page.documentId] }, func: pageInfo });
    if (!info) return { ok: false, error: "网页已经切换，请重新取快照。" };
    await addSnippets(tabId, page.documentId, tab.url, errors);
    // 列条目时不截图（screenshot: false）：截图占每秒两次的配额，侧边栏只在发送时要
    const wantShot = tab.active && message.screenshot !== false;
    for (const error of errors) {
      error.message = redactDiagnosticText(error.message).slice(0, 2048);
      if (error.stack) error.stack = redactDiagnosticText(error.stack).slice(0, 8192);
      if (error.file) error.file = /^https?:\/\//i.test(error.file) ? redactUrl(error.file).slice(0, 2000) : "[REDACTED URL]";
    }
    const diagnostic: ClipDiagnostic = {
      capturedAt: Date.now(),
      page: { ...info.page, title: redactDiagnosticText(info.page.title).slice(0, 200), url: redactUrl(tab.url).slice(0, 2000) },
      errors, requests: rows, storageKeys: info.storageKeys
    };
    // 等用户筛选、移除本地字段后再按上传上限裁剪，避免提前丢掉选中接口的正文。
    const screenshot = wantShot ? await captureVisible(tabId, tab.windowId, { format: "png" }, tab.url).catch(() => undefined) : undefined;
    // 同地址刷新也会换文档，不能把新文档的截图配给旧的报错。
    const alive = await chrome.scripting.executeScript({ target: { tabId, documentIds: [page.documentId] }, func: () => true }).catch(() => []);
    if (!alive.length || (await chrome.tabs.get(tabId)).url !== tab.url) return { ok: false, error: "网页已经切换，请重新取快照。" };
    if (!screenshot && wantShot) missingPermissions.push("截图需要点击扩展图标或授权所有网站");
    return { ok: true, summary, snapshot: { diagnostic, ...(screenshot ? { screenshot } : {}) } };
  }
  /** 开关改了推给已打开页面的诊断桥（桥只在主文档）；没有桥的标签页发不到，忽略。 */
  async function pushConsoleSetting(enabled: boolean) {
    const message: DiagnosticConsoleChanged = { type: DIAGNOSTIC_CONSOLE_CHANGED, enabled };
    const tabs = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    for (const tab of tabs) {
      if (tab.id !== undefined) void chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => undefined);
    }
  }
  function install() {
    requests.install();
    // 以前诊断桥自己听 storage.onChanged；local 关给内容脚本以后收不到了，改由后台听了再推。
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && DIAGNOSTIC_CONSOLE_STORAGE_KEY in changes) void pushConsoleSetting(changes[DIAGNOSTIC_CONSOLE_STORAGE_KEY].newValue === true);
    });
    // 刷新或同站导航也会换掉页面缓冲，即使新文档一直没有报错，标签数字也要归零。
    chrome.tabs.onUpdated.addListener((tabId, change) => {
      if (change.status === "complete") changed(tabId);
    });
  }
  return { install, handleMessage };
}
