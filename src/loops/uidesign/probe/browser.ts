/**
 * A page snapshot from the owner's own browser (docs/v2/loops/ui-design.md §8.3): the extension runs the
 * page script (probe/collect.ts) in a tab on its site list, through the assistant's browser channel
 * (`/api/browser/bridge`, a `read` task with `probe`), and answers the tree and a screenshot of the
 * visible part. Logins and real data are the owner's own.
 */
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { compMatchers, type CollectOptions } from "./collect.ts";
import { ProbeError, probeFromResult } from "./server.ts";
import type { Probe, Spec } from "../types.ts";

/** What an extension that can take a page snapshot announces when it connects. */
export const PROBE_CAPABILITY = "uidesign-probe-v1";

/** A browser that could take the snapshot now: online, the owner at it, and an extension that knows how. */
export async function probeBrowserReady(ctx: ToolContext): Promise<boolean> {
  const { browserBridge } = await import("../../../adapters/remote/bridge/browser-bridge.ts");
  return browserBridge(ctx.app, ctx.userId).list().some((b) => b.presence && b.capabilities.includes(PROBE_CAPABILITY));
}

const sameUrl = (a: string, b: string) => {
  const x = URL.parse(a), y = URL.parse(b);
  if (!x || !y) return false;
  x.hash = y.hash = "";
  return x.href === y.href;
};
const samePage = (a: string, b: string) => {
  const x = URL.parse(a), y = URL.parse(b);
  return !!x && !!y && x.origin === y.origin && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "");
};

export type BrowserProbeInput = { url?: string; tabId?: number; browserId?: string; selector?: string; spec?: Spec | null; srcAttrs?: string[]; maxNodes?: number; scene?: string };

/**
 * Snapshot a tab: the one given, else the tab showing `url` (the same address, else the same page),
 * else the tab this conversation came from. Tabs off the site list are not seen.
 */
export async function probeInBrowser(ctx: ToolContext, a: BrowserProbeInput): Promise<{ probe: Probe; shot: Uint8Array | null; shotNote?: string; tab: { tabId: number; url: string } }> {
  const { browserBridge, offlineMessage } = await import("../../../adapters/remote/bridge/browser-bridge.ts");
  const { getTabs } = await import("../../../adapters/remote/browser/browser-tools.ts");
  const bridge = browserBridge(ctx.app, ctx.userId);
  const browsers = bridge.list();
  if (!browsers.length) throw new ProbeError("browser", 409, offlineMessage);
  const id = a.browserId ?? ctx.browser?.id ?? (browsers.length === 1 ? browsers[0].browserId : browsers.find((b) => b.presence)?.browserId);
  const b = browsers.find((x) => x.browserId === id);
  if (!b) throw new ProbeError("browser", 409, a.browserId ? `浏览器 ${a.browserId} 没连上` : "连着好几个浏览器：给 browser（browser_tabs 列出的 browserId）");
  if (!b.capabilities.includes(PROBE_CAPABILITY)) throw new ProbeError("browser", 409, "本人的 Chrome 扩展还不会采页面快照：请本人更新扩展、重新连接后再试，或用 via=server");
  const deadline = Date.now() + ctx.app.config.browserBridge.timeoutSeconds * 1000;
  const list = await getTabs(ctx, b, deadline);
  if (!list.ok) throw new ProbeError("browser", 502, list.error ?? "读不到标签页");
  const tab = a.tabId !== undefined ? list.tabs.find((t) => t.tabId === a.tabId)
    : a.url ? list.tabs.find((t) => sameUrl(t.url, a.url!)) ?? list.tabs.find((t) => samePage(t.url, a.url!))
    : list.tabs.find((t) => t.tabId === ctx.browser?.tabId) ?? list.tabs.find((t) => t.active);
  if (!tab) throw new ProbeError("open", 404, a.tabId !== undefined ? `标签页 ${a.tabId} 不在，或站点不在扩展的名单里` : a.url ? `本人的浏览器里没有开着 ${a.url}（或站点不在扩展的名单里）：请本人打开这一页后再试` : "不知道采哪个标签页：给页面地址或 tab");
  const collect: CollectOptions = { ...(a.selector ? { selector: a.selector } : {}), ...(a.srcAttrs ? { srcAttrs: a.srcAttrs } : {}),
    ...(a.maxNodes ? { maxNodes: a.maxNodes } : {}), components: compMatchers(a.spec) };
  const reply = await bridge.send(ctx, b.browserId, "read", { origin: new URL(tab.url).origin, probe: collect, screenshot: true }, tab.tabId, deadline, undefined, "采页面快照");
  if (!reply.ok) throw new ProbeError("browser", 502, reply.error ?? "扩展没有采到页面");
  const raw = reply.result?.probe;
  if (typeof raw !== "string") throw new ProbeError("browser", 502, reply.truncated?.includes("probe") ? "页面太大，快照超过了浏览器通道的上限：给 selector 只采一块，或调小 maxNodes" : "扩展没有交回页面快照：请本人更新扩展后再试");
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ProbeError("browser", 502, "扩展交回的页面快照读不了");
  }
  const probe = probeFromResult(value, "browser", tab.url, a.scene);
  const png = typeof reply.result?.screenshot === "string" ? Buffer.from(reply.result.screenshot, "base64") : null;
  const shotNote = png ? undefined : typeof reply.result?.screenshotError === "string" ? `没有截图：${reply.result.screenshotError}` : reply.truncated?.includes("screenshot") ? "截图太大，没有带回来" : undefined;
  return { probe, shot: png?.length ? png : null, ...(shotNote ? { shotNote } : {}), tab: { tabId: tab.tabId, url: tab.url } };
}
