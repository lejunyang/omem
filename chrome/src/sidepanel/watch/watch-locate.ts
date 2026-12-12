import type { WatchLocateMessage, WatchLocateResponse } from "../../shared/watch/watch-messages";
import type { WatchLocator } from "../../shared/watch/watch-task";

/**
 * 在一个标签页上按定位标出一块（后台 omem-watch:locate，background/watch/watch-marks.ts）：滚过去、闪一下虚线框。
 * 「观察」页里别的浏览器建的任务、「这一页」列出的观察项共用；定位来自 omem，后台会再校验形状和地址。
 * 找不到时后台回“这一页上找不到这一块”，原样抛给调用方显示。
 */
export async function locateWatch(tabId: number, url: string, locator: WatchLocator): Promise<void> {
  const message: WatchLocateMessage = { type: "omem-watch:locate", tabId, url, locator };
  const reply = (await chrome.runtime.sendMessage(message).catch((error: unknown) => ({ ok: false, error: (error as Error).message }))) as WatchLocateResponse | undefined;
  if (!reply) throw new Error("扩展后台没有回答，稍后再试。");
  if (!reply.ok) throw new Error(reply.error);
}
