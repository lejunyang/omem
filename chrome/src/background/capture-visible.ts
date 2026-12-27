// captureVisibleTab 的配额属于整个扩展。多个调用者同时在等时也要依次截图。
let previous = Promise.resolve();
let lastCapture = 0;

export function captureVisible(tabId: number, windowId: number, options: chrome.tabs.CaptureVisibleTabOptions, url?: string, signal?: AbortSignal): Promise<string> {
  const capture = previous.then(async () => {
    const wait = lastCapture + 560 - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    // 等待配额期间可能切了标签页。截图前后都核对，避免把别的页面装进材料。
    const matches = async () => {
      const tab = await chrome.tabs.get(tabId);
      return tab.active && tab.windowId === windowId && (!url || tab.url === url);
    };
    if (!(await matches())) throw new Error("当前显示的标签页已经切换。");
    // 排队或查标签页时可能已停录，调用 Chrome 截图前做最后一次检查。
    signal?.throwIfAborted();
    lastCapture = Date.now();
    const data = await chrome.tabs.captureVisibleTab(windowId, options);
    if (!(await matches())) throw new Error("截图期间页面已经切换。");
    return data;
  });
  previous = capture.then(() => undefined, () => undefined);
  return capture;
}
