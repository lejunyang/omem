export const attachedTabs = new Set<number>();

export async function detachDebugger(tabId: number): Promise<void> {
  if (!attachedTabs.has(tabId)) {
    return;
  }
  await new Promise<void>((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      attachedTabs.delete(tabId);
      resolve();
    });
  });
}

export async function continueRequest(tabId: number, requestId: string, sessionId?: string): Promise<void> {
  await sendDebuggerCommand(tabId, "Fetch.continueRequest", { requestId }, sessionId);
}

export async function sendDebuggerCommand<T = unknown>(
  tabId: number,
  method: string,
  commandParams?: Record<string, unknown>,
  sessionId?: string
): Promise<T> {
  return new Promise((resolve, reject) => {
    // Chrome 125+ 支持 flat session；旧类型包未声明该字段，结构化变量保持 callback 兼容。
    const target = sessionId ? { tabId, sessionId } : { tabId };
    chrome.debugger.sendCommand(target, method, commandParams, (result) => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(createDebuggerError(error.message));
        return;
      }
      resolve(result as T);
    });
  });
}

export function createDebuggerError(message: string | undefined): Error {
  const error = new Error(message || "Debugger is unavailable.");
  if (isDebuggerUnavailableMessage(error.message)) {
    error.name = "DebuggerUnavailableError";
  }
  return error;
}

export function isDebuggerUnavailableError(error: unknown): error is Error {
  return error instanceof Error && error.name === "DebuggerUnavailableError";
}

function isDebuggerUnavailableMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("another debugger") ||
    normalized.includes("debugger is not attached") ||
    normalized.includes("cannot access") ||
    normalized.includes("user") ||
    normalized.includes("canceled") ||
    normalized.includes("cancelled")
  );
}

export function debuggerRecoveryHint(message: string): string {
  const normalized = message.toLowerCase();
  if (normalized.includes("another debugger")) {
    return "请关闭其他正在调试该页面的工具或扩展，然后切回 DevTools 的「omem」面板重试。";
  }

  return "请在 chrome://extensions 重新加载「omem 助手」扩展，刷新被检查页面，重新打开 DevTools；Chrome 出现调试器访问提示时选择「允许」。";
}
