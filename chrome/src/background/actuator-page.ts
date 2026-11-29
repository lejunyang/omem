import { parseDomReply, type DomCommand, type DomReply } from "../shared/actuator-messages.ts";
import type { PageFetchInput, PageFetchResult } from "../inject/browser-fetch.ts";
import { captureVisible } from "./capture-visible.ts";

/** 只调用本扩展打包的隔离世界执行器，文档 id 避免一次操作跨导航落到另一页。 */
export async function invokeActuator(tab: chrome.tabs.Tab & { id: number; url: string }, command: DomCommand, sites: string[], expiresAt = Date.now() + 15_000): Promise<DomReply> {
  const [injected] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["inject/dom-actuator.js"], injectImmediately: true });
  const [reply] = await chrome.scripting.executeScript({ target: { tabId: tab.id, documentIds: [injected!.documentId!] }, injectImmediately: true,
    func: (c: DomCommand, allowed: string[], url: string, deadline: number) => (globalThis as typeof globalThis & { __omemActuator: (c: DomCommand, sites: string[], url: string, expiresAt: number) => Promise<DomReply> }).__omemActuator(c, allowed, url, deadline),
    args: [command, sites, tab.url, expiresAt] });
  return parseDomReply(reply?.result);
}
export async function actuatorScreenshot(tab: chrome.tabs.Tab & { id: number; url: string }, sites: string[]): Promise<string> {
  const hidden = await invokeActuator(tab, { kind: "capture-hide" }, sites);
  if (!hidden.ok) throw new Error(hidden.error);
  try { return await captureVisible(tab.id, tab.windowId, { format: "png" }, tab.url); }
  finally { await invokeActuator(tab, { kind: "capture-restore" }, sites).catch(() => undefined); }
}
/** 请求留在 MAIN world 用页面登录；后台不会读取 Cookie、Storage 或生成凭据头。 */
export async function actuatorFetch(tabId: number, input: PageFetchInput, signal: AbortSignal): Promise<PageFetchResult> {
  const [injected] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["inject/browser-fetch.js"] });
  signal.throwIfAborted();
  const target = { tabId, documentIds: [injected!.documentId!] };
  const abort = () => { void chrome.scripting.executeScript({ target, world: "MAIN",
    func: (id: string) => (globalThis as typeof globalThis & { __omemBrowserFetchCancel?: (id: string) => void }).__omemBrowserFetchCancel?.(id), args: [input.id]
  }).catch(() => undefined); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const [reply] = await chrome.scripting.executeScript({ target, world: "MAIN", func: (request: PageFetchInput) =>
      (globalThis as typeof globalThis & { __omemBrowserFetch: (input: PageFetchInput) => Promise<PageFetchResult> }).__omemBrowserFetch(request), args: [input] });
    signal.throwIfAborted();
    const result = reply?.result;
    if (!result || !Number.isInteger(result.status) || result.status < 0 || result.status > 599 || typeof result.text !== "string" || result.text.length > 400_000 || typeof result.contentType !== "string") throw new Error("页面返回的请求结果格式不对");
    return { status: result.status, text: result.text, contentType: result.contentType.slice(0, 256), truncated: result.truncated === true };
  } finally { signal.removeEventListener("abort", abort); }
}
