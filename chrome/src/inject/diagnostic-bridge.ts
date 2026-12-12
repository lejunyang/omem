import { DIAGNOSTIC_READY, DIAGNOSTIC_CHANGED, DIAGNOSTIC_CONSOLE_ON, DIAGNOSTIC_CONSOLE_OFF } from "../shared/diagnostics/diagnostic-console";
import { DIAGNOSTIC_CONSOLE_CHANGED } from "../shared/diagnostics/diagnostic-messages";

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
  // storage.local 只对扩展自己的页面开放（令牌在里面，见 background/storage-access.ts），这里不能直接读：
  // 开始时问后台一次，之后管理页改了由后台推过来。
  void chrome.runtime.sendMessage({ type: "omem-diag:console" })
    .then((response: { enabled?: unknown } | undefined) => {
      enabled ??= response?.enabled === true; // 后台推来的新值先到时以它为准。
      syncConsole();
    })
    .catch(() => undefined);
  chrome.runtime.onMessage.addListener((message: unknown) => {
    const data = message as { type?: unknown; enabled?: unknown } | null;
    if (data?.type !== DIAGNOSTIC_CONSOLE_CHANGED) return;
    enabled = data.enabled === true;
    syncConsole();
  });
}
