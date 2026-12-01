// DevTools 面板里去管理页「允许助手使用的站点」：面板页面不一定拿得到 chrome.tabs（DevTools 页面能用的扩展 API 是个子集），
// 拿得到就开一个扩展的标签页，拿不到退回 window.open（扩展页面打开自己的地址不受限制）。地址带 #sites，落在站点那一类。
export function openAssistantSites(): void {
  const url = chrome.runtime.getURL("options.html#sites");
  if (chrome.tabs?.create) {
    void chrome.tabs.create({ url }).catch(() => window.open(url, "_blank"));
    return;
  }
  window.open(url, "_blank");
}
