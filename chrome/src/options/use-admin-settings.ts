import { onBeforeUnmount, onMounted, ref } from "vue";
import { ASSISTANT_SITES_STORAGE_KEY, loadAssistantSites, normalizeAssistantSites, saveAssistantSites } from "../shared/bridge/assistant-sites";
import { DIAGNOSTIC_CONSOLE_STORAGE_KEY, loadDiagnosticConsole, saveDiagnosticConsole } from "../shared/diagnostics/diagnostic-console";
import { DEFAULT_HERE_SETTINGS, HERE_SETTINGS_STORAGE_KEY, type HereSettings, loadHereSettings, normalizeHereSettings, saveHereSettings } from "../shared/here/here-settings";
import { DEFAULT_WATCH_OVERLAY, loadWatchOverlay, normalizeWatchOverlay, saveWatchOverlay, WATCH_OVERLAY_STORAGE_KEY, type WatchOverlaySettings } from "../shared/watch/watch-overlay";
import { DEFAULT_RECORD_OVERLAY, loadRecordOverlay, normalizeRecordOverlay, RECORD_OVERLAY_STORAGE_KEY, type RecordOverlaySettings, saveRecordOverlay } from "../shared/recording/record-overlay";

// 管理页上存在 chrome.storage.local 里的几项设置：允许助手使用的站点、「这一页」的三项、console 要不要记、
// 录制时页面上的控制条和红框、观察的标记什么时候显示。
// 读写都经各自 shared/ 里的模型（走 extension-storage.ts）；别处（侧边栏的诊断页、另一个管理页标签）改了，
// 这里经 storage.onChanged 跟着变。写失败时把错误给页面显示，不假装存上了。
export function useAdminSettings() {
  const loaded = ref(false);
  const sites = ref<string[]>([]);
  const here = ref<HereSettings>({ ...DEFAULT_HERE_SETTINGS });
  const consoleOn = ref(false);
  const recordOverlay = ref<RecordOverlaySettings>({ ...DEFAULT_RECORD_OVERLAY });
  const watchOverlay = ref<WatchOverlaySettings>({ ...DEFAULT_WATCH_OVERLAY });
  const error = ref("");

  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== "local") return;
    if (ASSISTANT_SITES_STORAGE_KEY in changes) sites.value = normalizeAssistantSites(changes[ASSISTANT_SITES_STORAGE_KEY].newValue);
    if (HERE_SETTINGS_STORAGE_KEY in changes) here.value = normalizeHereSettings(changes[HERE_SETTINGS_STORAGE_KEY].newValue);
    if (DIAGNOSTIC_CONSOLE_STORAGE_KEY in changes) consoleOn.value = changes[DIAGNOSTIC_CONSOLE_STORAGE_KEY].newValue === true;
    if (RECORD_OVERLAY_STORAGE_KEY in changes) recordOverlay.value = normalizeRecordOverlay(changes[RECORD_OVERLAY_STORAGE_KEY].newValue);
    if (WATCH_OVERLAY_STORAGE_KEY in changes) watchOverlay.value = normalizeWatchOverlay(changes[WATCH_OVERLAY_STORAGE_KEY].newValue);
  };

  onMounted(async () => {
    chrome.storage.onChanged.addListener(onChanged);
    try {
      [sites.value, here.value, consoleOn.value, recordOverlay.value, watchOverlay.value] = await Promise.all([
        loadAssistantSites(chrome.storage.local),
        loadHereSettings(chrome.storage.local),
        loadDiagnosticConsole(),
        loadRecordOverlay(chrome.storage.local),
        loadWatchOverlay(chrome.storage.local)
      ]);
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
    recordOverlay,
    watchOverlay,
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
    }),
    setRecordOverlay: (patch: Partial<RecordOverlaySettings>) => save(async () => {
      recordOverlay.value = { ...recordOverlay.value, ...patch };
      await saveRecordOverlay(chrome.storage.local, recordOverlay.value);
    }),
    setWatchOverlay: (patch: Partial<WatchOverlaySettings>) => save(async () => {
      watchOverlay.value = { ...watchOverlay.value, ...patch };
      await saveWatchOverlay(chrome.storage.local, watchOverlay.value);
    })
  };
}

export type AdminSettings = ReturnType<typeof useAdminSettings>;
