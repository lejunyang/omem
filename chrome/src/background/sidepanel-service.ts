import { savePendingView, SIDEPANEL_OPEN_COMMAND, type SidepanelOpenMessage } from "../shared/sidepanel";

// 打开侧边栏：popup 之外的入口（快捷键、页面里的工具条）都经过这里。侧边栏里有几页由侧边栏自己管，
// 这里只负责打开，并把“打开后显示哪一页”记进 chrome.storage.session（见 shared/sidepanel.ts）。

/**
 * 打开某个窗口的侧边栏。chrome.sidePanel.open 要在用户手势里调用：先同步发起打开，再写要显示的页面，
 * 不能先 await 写 storage，否则手势已经过去、打开会被拒。写入很快，侧边栏加载时读得到；读早了也会从 onChanged 收到。
 */
export async function openSidepanel(windowId: number, view?: string): Promise<void> {
  const opening = chrome.sidePanel.open({ windowId });
  if (view) void savePendingView(chrome.storage.session, { view, windowId, at: Date.now() }).catch(() => undefined);
  await opening;
}

export function createSidepanelService() {
  async function handleMessage(message: SidepanelOpenMessage, sender: chrome.runtime.MessageSender): Promise<{ ok: boolean; error?: string }> {
    const windowId = message.windowId ?? sender.tab?.windowId;
    if (typeof windowId !== "number") return { ok: false, error: "没有找到窗口。" };
    if (message.onlyIfOpen) {
      if (message.view) await savePendingView(chrome.storage.session, { view: message.view, windowId, at: Date.now() });
      return { ok: true };
    }
    // 从页面里的按钮转过来时手势可能已经不算数而被拒，页面会提示改用快捷键。
    return openSidepanel(windowId, message.view).then(
      () => ({ ok: true }),
      (error: unknown) => ({ ok: false, error: String(error) })
    );
  }

  async function handleCommand(command: string, tab?: chrome.tabs.Tab): Promise<void> {
    if (command === SIDEPANEL_OPEN_COMMAND && typeof tab?.windowId === "number") await openSidepanel(tab.windowId);
  }

  return { handleMessage, handleCommand };
}
