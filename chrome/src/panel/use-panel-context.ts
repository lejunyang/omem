import { computed, inject, onBeforeUnmount, onMounted, provide, ref, type InjectionKey } from "vue";
import {
  type DevtoolsRequest,
  getResponseBodySkipReason,
  type NetworkRecord,
  type RequestInitiator,
  toNetworkRecord
} from "../shared/network/network";
import {
  STATUS_FILTERS,
  type StatusFilter,
  TYPE_FILTERS,
  type TypeFilter,
  validateAdvancedQuery
} from "../shared/network/network-filters";
import { getCopyText, type CopyAction } from "../shared/network/network-copy";
import { type NetworkControlSettings, THROTTLING_PROFILES, type ThrottlingProfileId } from "../shared/network/network-controls";
import { getHarLog, getRequestContent } from "./devtools-api";
import { COPY_ACTIONS, DETAIL_TABS, FILTER_EXAMPLES, FILTER_FIELD_OPTIONS } from "./panel-options";
import type { DetailTab } from "./panel-types";
import {
  matchesPanelRecordFilters,
  shouldClearRecordsBeforeRequest,
  shouldClearRecordsOnNavigation,
  shouldReplaceRecordsFromHar
} from "./network-records";
import { loadNetworkControlsFromStorage, persistNetworkControlsToStorage } from "./persistent-state";
import { useFilterManager } from "./use-filter-manager";
import { CDP_MODE_STORAGE_KEY, type CdpMode, loadCdpMode, normalizeCdpMode, saveCdpMode } from "../shared/network/cdp-mode";
import { injectPageHook, inspectedOriginPattern, readHookInitiator, readHookMocked } from "./page-hook-client";

type RuntimeResponse = {
  ok?: boolean;
  error?: string;
  debuggerUnavailable?: boolean;
  cdpDisabled?: boolean;
  recoveryHint?: string;
  initiator?: RequestInitiator;
  mocked?: boolean;
  mode?: "cdp" | "hook";
};

const CONTEXT_MENU_WIDTH = 220;
const CONTEXT_MENU_HEIGHT = 280;
const CONTEXT_MENU_MARGIN = 8;

const panelContextKey: InjectionKey<PanelContext> = Symbol("OmemPanelContext");

export function usePanelContext() {
  const records = ref<NetworkRecord[]>([]);
  const selectedId = ref("");
  const filter = ref("");
  const message = ref("");
  const networkControlMessage = ref("");
  const debuggerWarning = ref("");
  const cdpMode = ref<CdpMode>("off");
  const cdpEnabled = computed(() => cdpMode.value === "on");
  /** 不用 CDP 时调用栈和“这条是不是 Mock 的”由页面钩子处理；sitePermission 表示被检查站点是否已授权（已授权才能从第一个请求生效）。 */
  const hookMode = ref(false);
  const sitePermission = ref<"granted" | "missing" | "unknown">("unknown");
  let inspectedOrigin: string | null = null;
  const isRecording = ref(true);
  const preserveLog = ref(false);
  const disableCache = ref(false);
  const throttlingProfile = ref<ThrottlingProfileId>("none");
  const showPresetManager = ref(false);
  const showMoreActions = ref(false);
  const showFilterSyntaxDialog = ref(false);
  const showFilterBuilderDialog = ref(false);
  const selectedTypeFilter = ref<TypeFilter>("all");
  const selectedStatusFilter = ref<StatusFilter>("all");
  const activeDetailTab = ref<DetailTab>("headers");
  const contextMenu = ref<{
    visible: boolean;
    x: number;
    y: number;
    record: NetworkRecord | null;
  }>({
    visible: false,
    x: 0,
    y: 0,
    record: null
  });

  const filterManager = useFilterManager({
    filter,
    message,
    selectedStatusFilter,
    selectedTypeFilter
  });

  const filteredRecords = computed(() =>
    records.value.filter((record) =>
      matchesPanelRecordFilters({
        record,
        filter: filter.value,
        typeFilter: selectedTypeFilter.value,
        statusFilter: selectedStatusFilter.value,
        matchesEnabledPresets: filterManager.matchesEnabledFilterPresets
      })
    )
  );
  const selectedRecord = computed(
    () => records.value.find((record) => record.id === selectedId.value) ?? null
  );
  const statsText = computed(() => `${filteredRecords.value.length} / ${records.value.length} 次请求`);
  const filterValidation = computed(() => validateAdvancedQuery(filter.value));
  const enabledFilterSummaryText = computed(() =>
    filterManager.enabledPresetQueryPreview.value
      ? `${filterManager.enabledPresetSummary.value} / ${filterManager.enabledPresetQueryPreview.value}`
      : filterManager.enabledPresetSummary.value
  );
  const footerMessage = computed(() => {
    if (!filterValidation.value.valid) {
      return `筛选语法错误：${filterValidation.value.errors[0]}`;
    }
    if (networkControlMessage.value) {
      return networkControlMessage.value;
    }
    return message.value;
  });
  // 只有失败类提示标红；各处直接写 message 的文案都带「失败 / 错误 / 不可用」等字样，按文案判断最省事也最一致。
  const footerMessageIsError = computed(() => /失败|错误|不可用|无法|未生效/.test(footerMessage.value));
  let requestFinishedListener: ((request: unknown) => void) | null = null;
  let navigatedListener: ((url: string) => void) | null = null;

  onMounted(async () => {
    cdpMode.value = await loadCdpMode();
    chrome.storage.onChanged.addListener(handleCdpModeChange);
    await filterManager.loadPresets();
    await enableCdpObserver();
    await loadNetworkControls();
    await syncNetworkControls("");
    await loadExistingHar();
    installPanelVisibilitySync();
    installNetworkListeners();
  });

  onBeforeUnmount(() => {
    chrome.storage.onChanged.removeListener(handleCdpModeChange);
    void chrome.runtime
      .sendMessage({ type: "omem-net:disable-cdp-observer", tabId: chrome.devtools.inspectedWindow.tabId })
      .catch(() => undefined);
    uninstallNetworkListeners();
    uninstallPanelVisibilitySync();
  });

  async function loadExistingHar(): Promise<void> {
    try {
      const har = await getHarLog(chrome.devtools.network as unknown as Parameters<typeof getHarLog>[0]);
      const entries = har.entries ?? [];
      if (!shouldReplaceRecordsFromHar({ currentCount: records.value.length, entryCount: entries.length })) {
        return;
      }
      records.value = [];
      entries.forEach((entry) => addRequest(entry, false));
      message.value = "";
    } catch (error) {
      message.value = `读取 HAR 失败：${formatError(error)}`;
    }
  }

  function addRequest(request: DevtoolsRequest, shouldRender = true): void {
    const record = toNetworkRecord(request, records.value.length);
    if (
      shouldRender &&
      shouldClearRecordsBeforeRequest({
        preserveLog: preserveLog.value,
        record,
        currentCount: records.value.length
      })
    ) {
      records.value = [];
      selectedId.value = "";
    }

    const duplicated = records.value.some(
      (item) => item.url === record.url && item.startedAt === record.startedAt
    );

    if (!duplicated) {
      records.value.push(record);
      void enrichInitiator(record);
      void enrichMockStatus(record);
    }

    if (shouldRender && !selectedId.value) {
      selectedId.value = record.id;
    }
  }

  async function enableCdpObserver(): Promise<void> {
    try {
      const response = (await chrome.runtime.sendMessage({
        type: "omem-net:enable-cdp-observer",
        tabId: chrome.devtools.inspectedWindow.tabId
      })) as RuntimeResponse | undefined;
      if (!response?.ok) {
        setFooter(formatAndStoreFeatureError("调用栈观察启动失败", response), true);
        return;
      }
      clearDebuggerWarning();
      hookMode.value = response.mode === "hook";
      if (hookMode.value) await installPageHook();
    } catch (error) {
      setFooter(formatAndStoreFeatureError("调用栈观察启动失败", error), true);
    }
  }

  /** 不用 CDP：把页面钩子注入被检查页面并下发规则，同时检查站点授权。导航后会重复调用（幂等）。 */
  async function installPageHook(): Promise<void> {
    await injectPageHook();
    inspectedOrigin = await inspectedOriginPattern();
    sitePermission.value = inspectedOrigin
      ? (await chrome.permissions.contains({ origins: [inspectedOrigin] }).catch(() => false))
        ? "granted"
        : "missing"
      : "unknown";
  }

  /** 授权当前站点：之后页面钩子由内容脚本在页面最开始注入，调用栈和 Mock 集对最早的请求也生效。 */
  async function grantSitePermission(): Promise<void> {
    if (!inspectedOrigin) return;
    const granted = await chrome.permissions.request({ origins: [inspectedOrigin] }).catch(() => false);
    sitePermission.value = granted ? "granted" : "missing";
    if (granted) setFooter("已授权此站点，刷新页面后 Mock 从第一个请求开始生效。", false);
  }

  async function setCdpMode(next: CdpMode): Promise<void> {
    await saveCdpMode(next);
  }

  function handleCdpModeChange(changes: Record<string, chrome.storage.StorageChange>, areaName: string): void {
    if (areaName !== "local" || !(CDP_MODE_STORAGE_KEY in changes)) return;
    cdpMode.value = normalizeCdpMode(changes[CDP_MODE_STORAGE_KEY].newValue);
    // 切换后重新走一遍：CDP 开启时由后台连接并接管 Mock；关闭时回到页面钩子。
    void enableCdpObserver().then(() => syncNetworkControls(""));
  }

  function setFooter(text: string, _isError: boolean): void {
    message.value = text;
  }

  async function enrichInitiator(record: NetworkRecord): Promise<void> {
    if (record.initiator) {
      return;
    }
    if (hookMode.value) {
      const initiator = await readHookInitiator(record.method, record.url).catch(() => null);
      if (initiator) record.initiator = initiator;
      return;
    }
    try {
      const response = (await chrome.runtime.sendMessage({
        type: "omem-net:get-initiator",
        tabId: chrome.devtools.inspectedWindow.tabId,
        method: record.method,
        url: record.url
      })) as RuntimeResponse | undefined;
      const initiator = response?.initiator;
      if (response?.ok && initiator) {
        record.initiator = initiator;
      }
    } catch {
      // Initiator is best-effort; keep HAR data as the primary source.
    }
  }

  async function enrichMockStatus(record: NetworkRecord): Promise<void> {
    try {
      const response = (await chrome.runtime.sendMessage({
        type: "omem-mock:get-status",
        tabId: chrome.devtools.inspectedWindow.tabId,
        method: record.method,
        url: record.url
      })) as RuntimeResponse | undefined;
      if (response?.ok && response.mocked) {
        record.isMocked = true;
        return;
      }
      if (hookMode.value && (await readHookMocked(record.method, record.url))) {
        record.isMocked = true;
      }
    } catch {
      // Mock status is best-effort and only affects row decoration.
    }
  }

  async function selectRecord(record: NetworkRecord): Promise<void> {
    selectedId.value = record.id;
    if (record.bodyState === "unloaded") {
      await loadResponseBody(record);
    }
  }

  async function loadResponseBody(record: NetworkRecord): Promise<void> {
    const skipReason = getResponseBodySkipReason(record);
    if (skipReason) {
      record.bodyState = "skipped";
      record.responseBody = skipReason;
      message.value = skipReason;
      return;
    }

    record.bodyState = "loading";

    try {
      const { content, encoding } = await getRequestContent(record.har);
      record.responseBody = content;
      record.bodyEncoding = encoding;
      record.bodyState = "loaded";
      message.value = "";
    } catch (error) {
      record.bodyState = "failed";
      record.responseBody = `读取响应体失败：${formatError(error)}`;
    }
  }

  async function loadNetworkControls(): Promise<void> {
    const controls = await loadNetworkControlsFromStorage();
    preserveLog.value = controls.preserveLog;
    disableCache.value = controls.disableCache;
    throttlingProfile.value = controls.throttlingProfile;
  }

  async function persistNetworkControls(): Promise<void> {
    const controls = getNetworkControls();
    await persistNetworkControlsToStorage(controls);
    await syncNetworkControls("设置已更新");
  }

  async function updatePreserveLog(value: boolean): Promise<void> {
    preserveLog.value = value;
    await persistNetworkControls();
  }

  async function updateDisableCache(value: boolean): Promise<void> {
    disableCache.value = value;
    await persistNetworkControls();
  }

  async function updateThrottlingProfile(value: ThrottlingProfileId): Promise<void> {
    throttlingProfile.value = value;
    await persistNetworkControls();
  }

  /** reason 为空时静默同步（初始化、面板重新显示），只在出错时提示；用户改了设置才显示「已同步」。 */
  async function syncNetworkControls(reason: string): Promise<void> {
    if (!reason && !cdpEnabled.value) {
      // 没开 CDP 时禁用缓存 / 限速本来就不可用（界面已置灰），静默同步不再反复报同一件事。
      networkControlMessage.value = "";
      return;
    }
    try {
      const response = (await chrome.runtime.sendMessage({
        type: "omem-net:set-network-controls",
        tabId: chrome.devtools.inspectedWindow.tabId,
        controls: getNetworkControls()
      })) as RuntimeResponse | undefined;
      networkControlMessage.value = response?.ok
        ? reason
          ? `${reason}：网络控制已生效`
          : ""
        : formatAndStoreFeatureError("禁用缓存 / 限速未生效", response);
      if (response?.ok) {
        clearDebuggerWarning();
      }
    } catch (error) {
      networkControlMessage.value = formatAndStoreFeatureError("Network 控制不可用", error);
    }
  }

  function getNetworkControls(): NetworkControlSettings {
    return {
      preserveLog: preserveLog.value,
      disableCache: disableCache.value,
      throttlingProfile: throttlingProfile.value
    };
  }

  function openRequestMenu(event: MouseEvent, record: NetworkRecord): void {
    selectedId.value = record.id;
    contextMenu.value = {
      visible: true,
      x: clampToViewport(event.clientX, CONTEXT_MENU_WIDTH, window.innerWidth),
      y: clampToViewport(event.clientY, CONTEXT_MENU_HEIGHT, window.innerHeight),
      record
    };
  }

  function closeRequestMenu(): void {
    contextMenu.value.visible = false;
  }

  async function copyFromContextMenu(action: CopyAction): Promise<void> {
    const record = contextMenu.value.record;
    if (!record) {
      return;
    }

    if (action === "response" && record.bodyState === "unloaded") {
      await loadResponseBody(record);
    }

    await navigator.clipboard.writeText(getCopyText(record, action));
    message.value = COPY_ACTIONS.find((item) => item.value === action)?.label ?? "已复制";
    closeRequestMenu();
  }

  function clearRecords(): void {
    records.value = [];
    selectedId.value = "";
    message.value = "";
  }

  function installNetworkListeners(): void {
    // 请求完成事件只负责追加记录；是否因为刷新清空交给 onNavigated，避免单个请求误判导致列表突然消失。
    requestFinishedListener = (request) => {
      if (!isRecording.value) {
        return;
      }
      addRequest(request as DevtoolsRequest);
    };
    chrome.devtools.network.onRequestFinished.addListener(requestFinishedListener);

    navigatedListener = () => {
      // 不用 CDP 时，新文档里没有钩子（未授权站点）：导航后分几次补注入，幂等。
      if (hookMode.value) {
        for (const delay of [0, 300, 1500]) setTimeout(() => void installPageHook(), delay);
      }
      // DevTools 导航事件是刷新/跳转的权威信号：未开启保留日志时清空，开启时保留旧请求。
      if (shouldClearRecordsOnNavigation({ preserveLog: preserveLog.value, currentCount: records.value.length })) {
        clearRecords();
      }
    };
    chrome.devtools.network.onNavigated.addListener(navigatedListener);
  }

  function uninstallNetworkListeners(): void {
    // DevTools 面板可能被销毁后重新创建，卸载监听可避免重复注册导致同一个请求被追加多次。
    if (requestFinishedListener) {
      chrome.devtools.network.onRequestFinished.removeListener(requestFinishedListener);
      requestFinishedListener = null;
    }
    if (navigatedListener) {
      chrome.devtools.network.onNavigated.removeListener(navigatedListener);
      navigatedListener = null;
    }
  }

  function installPanelVisibilitySync(): void {
    document.addEventListener("visibilitychange", syncNetworkControlsWhenVisible);
    window.addEventListener("focus", syncNetworkControlsWhenVisible);
    window.addEventListener("pageshow", syncNetworkControlsWhenVisible);
  }

  function uninstallPanelVisibilitySync(): void {
    document.removeEventListener("visibilitychange", syncNetworkControlsWhenVisible);
    window.removeEventListener("focus", syncNetworkControlsWhenVisible);
    window.removeEventListener("pageshow", syncNetworkControlsWhenVisible);
  }

  function syncNetworkControlsWhenVisible(): void {
    if (document.visibilityState === "hidden") {
      return;
    }
    void syncNetworkControls("");
  }

  async function loadAllVisibleResponses(): Promise<void> {
    const targets = records.value.filter(
      (record) =>
        record.bodyState === "unloaded" &&
        matchesPanelRecordFilters({
          record,
          filter: filter.value,
          typeFilter: selectedTypeFilter.value,
          statusFilter: selectedStatusFilter.value,
          matchesEnabledPresets: filterManager.matchesEnabledFilterPresets
        })
    );
    for (const record of targets) {
      await loadResponseBody(record);
    }
    message.value = targets.length
      ? `已读取 ${targets.length} 条当前范围内请求的响应体，可继续使用筛选框搜索。`
      : "当前类型、状态和启用规则范围内的响应体均已读取。";
  }

  function exportHar(): void {
    const payload = {
      log: {
        version: "1.2",
        creator: {
          name: "omem 助手",
          version: "0.1.0"
        },
        entries: records.value.map((record) => record.har)
      }
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json"
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `omem-network-${Date.now()}.har`;
    link.click();
    URL.revokeObjectURL(url);
  }

  function openSourceLocation(url: string, lineNumber: number | null): void {
    if (!url) {
      message.value = "当前调用栈帧没有可打开的源文件 URL。";
      return;
    }
    chrome.devtools.panels.openResource(url, lineNumber ?? 0, () => {
      const error = chrome.runtime.lastError;
      message.value = error ? `打开源文件失败：${error.message}` : "";
    });
  }

  function clearDebuggerWarning(): void {
    debuggerWarning.value = "";
  }

  function formatAndStoreFeatureError(prefix: string, errorOrResponse: unknown): string {
    const response = normalizeRuntimeError(errorOrResponse);
    if (response.cdpDisabled) {
      // 没开 CDP 不是故障，不弹调试器警告，只说明需要什么。
      return `${prefix}：需要开启「CDP 增强」`;
    }
    if (response.debuggerUnavailable) {
      const hint = response.recoveryHint ? ` ${response.recoveryHint}` : "";
      const messageText = `${prefix}：debugger 不可用（${response.error}）。${hint}`;
      debuggerWarning.value = messageText;
      return messageText;
    }

    return `${prefix}：${response.error}`;
  }

  return {
    ...filterManager,
    activeDetailTab,
    cdpEnabled,
    cdpMode,
    footerMessageIsError,
    grantSitePermission,
    hookMode,
    setCdpMode,
    sitePermission,
    clearDebuggerWarning,
    clearRecords,
    closeRequestMenu,
    contextMenu,
    copyActions: COPY_ACTIONS,
    copyFromContextMenu,
    debuggerWarning,
    detailTabs: DETAIL_TABS,
    disableCache,
    enabledFilterSummaryText,
    exportHar,
    filter,
    filterExamples: FILTER_EXAMPLES,
    filterFieldOptions: FILTER_FIELD_OPTIONS,
    filteredRecords,
    filterValidation,
    footerMessage,
    isRecording,
    loadAllVisibleResponses,
    loadResponseBody,
    loadExistingHar,
    openRequestMenu,
    openSourceLocation,
    preserveLog,
    records,
    selectedId,
    selectedRecord,
    selectRecord,
    selectedStatusFilter,
    selectedTypeFilter,
    showFilterBuilderDialog,
    showFilterSyntaxDialog,
    showMoreActions,
    showPresetManager,
    statsText,
    statusFilters: STATUS_FILTERS,
    throttlingProfile,
    throttlingProfiles: THROTTLING_PROFILES,
    typeFilters: TYPE_FILTERS,
    updateDisableCache,
    updatePreserveLog,
    updateThrottlingProfile
  };
}

export type PanelContext = ReturnType<typeof usePanelContext>;

export function providePanelContext(context: PanelContext): void {
  provide(panelContextKey, context);
}

export function useInjectedPanelContext(): PanelContext {
  const context = inject(panelContextKey);
  if (!context) {
    throw new Error("omem panel context is not provided.");
  }
  return context;
}

function clampToViewport(position: number, size: number, viewportSize: number): number {
  const maxPosition = Math.max(CONTEXT_MENU_MARGIN, viewportSize - size - CONTEXT_MENU_MARGIN);
  return Math.max(CONTEXT_MENU_MARGIN, Math.min(position, maxPosition));
}

function normalizeRuntimeError(errorOrResponse: unknown): Required<Pick<RuntimeResponse, "error">> &
  Pick<RuntimeResponse, "debuggerUnavailable" | "recoveryHint" | "cdpDisabled"> {
  if (errorOrResponse && typeof errorOrResponse === "object" && !(errorOrResponse instanceof Error)) {
    const response = errorOrResponse as RuntimeResponse;
    return {
      error: response.error ?? "后台没有响应，请重新打开 DevTools。",
      debuggerUnavailable: response.debuggerUnavailable,
      recoveryHint: response.recoveryHint,
      cdpDisabled: response.cdpDisabled
    };
  }

  return {
    error: formatError(errorOrResponse),
    debuggerUnavailable: false,
    recoveryHint: ""
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
