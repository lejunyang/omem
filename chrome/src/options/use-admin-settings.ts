import { onBeforeUnmount, onMounted, ref } from "vue";
import { ASSISTANT_SITES_STORAGE_KEY, loadAssistantSites, normalizeAssistantSites, saveAssistantSites } from "../shared/assistant-sites";
import { DIAGNOSTIC_CONSOLE_STORAGE_KEY, loadDiagnosticConsole, saveDiagnosticConsole } from "../shared/diagnostic-console";
import { DEFAULT_HERE_SETTINGS, HERE_SETTINGS_STORAGE_KEY, type HereSettings, loadHereSettings, normalizeHereSettings, saveHereSettings } from "../shared/here-settings";

// 管理页上存在 chrome.storage.local 里的几项设置：允许助手使用的站点、「这一页」的三项、console 要不要记。
// 读写都经各自 shared/ 里的模型（走 extension-storage.ts）；别处（侧边栏的诊断页、另一个管理页标签）改了，
// 这里经 storage.onChanged 跟着变。写失败时把错误给页面显示，不假装存上了。
export function useAdminSettings() {
  const loaded = ref(false);
  const sites = ref<string[]>([]);
  const here = ref<HereSettings>({ ...DEFAULT_HERE_SETTINGS });
  const consoleOn = ref(false);
  const error = ref("");

  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== "local") return;
    if (ASSISTANT_SITES_STORAGE_KEY in changes) sites.value = normalizeAssistantSites(changes[ASSISTANT_SITES_STORAGE_KEY].newValue);
    if (HERE_SETTINGS_STORAGE_KEY in changes) here.value = normalizeHereSettings(changes[HERE_SETTINGS_STORAGE_KEY].newValue);
    if (DIAGNOSTIC_CONSOLE_STORAGE_KEY in changes) consoleOn.value = changes[DIAGNOSTIC_CONSOLE_STORAGE_KEY].newValue === true;
  };

  onMounted(async () => {
    chrome.storage.onChanged.addListener(onChanged);
    try {
      [sites.value, here.value, consoleOn.value] = await Promise.all([loadAssistantSites(chrome.storage.local), loadHereSettings(chrome.storage.local), loadDiagnosticConsole()]);
    } catch (reason) {
      error.value = `读不到设置：${(reason as Error).message}`;
    }
    loaded.value = true;
  });
  onBeforeUnmount(() => chrome.storage.onChanged.removeListener(onChanged));

  async function save(write: () => Promise<void>): Promise<void> {
    try {
      await write();
      error.value = "";
    } catch (reason) {
      error.value = `没存上：${(reason as Error).message}`;
    }
  }

  return {
    loaded,
    sites,
    here,
    consoleOn,
    error,
    setSites: (next: string[]) => save(async () => {
      sites.value = next;
      await saveAssistantSites(chrome.storage.local, next);
    }),
    setHere: (patch: Partial<HereSettings>) => save(async () => {
      here.value = { ...here.value, ...patch };
      await saveHereSettings(chrome.storage.local, here.value);
    }),
    setConsole: (on: boolean) => save(async () => {
      consoleOn.value = on;
      await saveDiagnosticConsole(on);
    })
  };
}

export type AdminSettings = ReturnType<typeof useAdminSettings>;
