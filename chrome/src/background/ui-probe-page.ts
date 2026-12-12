import type { CollectOptions, CollectResult } from "../../../src/loops/uidesign/probe/collect.ts";
import { redactProbeTexts } from "../shared/pick/ui-probe.ts";

/**
 * 在任务标签页的主框架里采页面快照：先注入 inject/ui-probe.js（隔离世界），再调用它。
 * 同源 iframe 和打开的 Shadow DOM 由采集脚本自己往里走；跨域 iframe 只记占位，不往别的站点注入。
 * 返回 JSON 文本：快照可能有上千个节点，走通道时按整段文本单独计预算（bridge-results.ts）。
 */
export async function pageProbe(tabId: number, options: CollectOptions): Promise<string> {
  const [injected] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["inject/ui-probe.js"], injectImmediately: true });
  if (!injected?.documentId) throw new Error("页面快照的脚本没有注入进去");
  const [reply] = await chrome.scripting.executeScript({ target: { tabId, documentIds: [injected.documentId] }, injectImmediately: true,
    func: (o: CollectOptions) => (globalThis as typeof globalThis & { __omemUiProbe: (o: CollectOptions) => CollectResult }).__omemUiProbe(o), args: [options] });
  const result = reply?.result as CollectResult | undefined;
  if (!result || typeof result !== "object") throw new Error("页面快照的脚本没有交回结果");
  if (result.ok) redactProbeTexts(result.root);
  return JSON.stringify(result);
}
