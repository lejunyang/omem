import { getStorageItems, setStorageItems } from "../extension-storage.ts";

// 包装 console 会改变 DevTools 消息的来源行。只有本人明确打开时才包装。
export const DIAGNOSTIC_CONSOLE_STORAGE_KEY = "omem.diagnostic.console";
export const DIAGNOSTIC_READY = "omem:diagnostic-ready";
export const DIAGNOSTIC_CHANGED = "omem:diagnostic-changed";
export const DIAGNOSTIC_CONSOLE_ON = "omem:diagnostic-console-on";
export const DIAGNOSTIC_CONSOLE_OFF = "omem:diagnostic-console-off";

export async function loadDiagnosticConsole(): Promise<boolean> {
  const items = await getStorageItems(chrome.storage.local, DIAGNOSTIC_CONSOLE_STORAGE_KEY);
  return items[DIAGNOSTIC_CONSOLE_STORAGE_KEY] === true;
}

export async function saveDiagnosticConsole(enabled: boolean): Promise<void> {
  await setStorageItems(chrome.storage.local, { [DIAGNOSTIC_CONSOLE_STORAGE_KEY]: enabled });
}
