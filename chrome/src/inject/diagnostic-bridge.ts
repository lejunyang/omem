import {
  loadDiagnosticConsole, DIAGNOSTIC_READY, DIAGNOSTIC_CHANGED, DIAGNOSTIC_CONSOLE_ON, DIAGNOSTIC_CONSOLE_OFF, DIAGNOSTIC_CONSOLE_STORAGE_KEY
} from "../shared/diagnostic-console";

declare global {
  interface Window { __omemDiagnosticBridge?: boolean }
}

// 已注册站点也可能经 activeTab 重入。一个文档只装一个桥；页面只能提示变化，不能指定消息内容。
if (!window.__omemDiagnosticBridge) {
  window.__omemDiagnosticBridge = true;
  let pending = false;
  document.addEventListener(DIAGNOSTIC_CHANGED, () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      if (!chrome.runtime.id) return; // 扩展重新加载后，旧文档的桥已经失效。
      void chrome.runtime.sendMessage({ type: "omem-diag:page-changed" }).catch(() => undefined);
    }, 100);
  });

  // 两个 world 的到达顺序不固定。注册更新期间打开的页面和现注入的页面都再对齐一次当前设置。
  let enabled: boolean | undefined;
  const syncConsole = () => {
    if (enabled !== undefined) document.dispatchEvent(new Event(enabled ? DIAGNOSTIC_CONSOLE_ON : DIAGNOSTIC_CONSOLE_OFF));
  };
  document.addEventListener(DIAGNOSTIC_READY, syncConsole);
  void loadDiagnosticConsole().then(initial => {
    enabled ??= initial; // onChanged 已经送达的新值优先。
    syncConsole();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(DIAGNOSTIC_CONSOLE_STORAGE_KEY in changes)) return;
    enabled = changes[DIAGNOSTIC_CONSOLE_STORAGE_KEY].newValue === true;
    syncConsole();
  });
}
