import { createBridgeService } from "./background/bridge-service.ts";
import { restrictToTrustedContexts } from "./background/storage-access.ts";
import { createBridgeGate } from "./background/bridge-gate.ts";
import { createUploadSource } from "./background/upload-source.ts";
import { createCdpInput, performAim } from "./background/cdp-input.ts";
import { createActuatorService } from "./background/actuator-service.ts";
import { createAgentCapsuleService } from "./background/agent-capsule-service.ts";
import { matchMockInterface } from "./shared/mock-compile.ts";
import { createMockTabService } from "./background/mock-tab-service.ts";
import { createCdpMock, mockFetchPatterns } from "./background/mock-cdp.ts";
import { scriptKey } from "./shared/mock-hook-wire.ts";
import { createDiagnosticService } from "./background/diagnostic-service.ts";
import { isDiagnosticMessageType, type DiagnosticMessage } from "./shared/diagnostic-messages.ts";
import { createDeviceSimulatorService } from "./background/device-simulator-service";
import { DIAGNOSTIC_CONSOLE_STORAGE_KEY, loadDiagnosticConsole } from "./shared/diagnostic-console";
import { syncPageHookRegistration } from "./background/page-hook-registration";
import { clearSimulatorFallback, configureSimulatorFallback } from "./background/simulator-fallback";
import { createPickService } from "./background/pick-service";
import { createRecordingService } from "./background/recording-service";
import { createContextService } from "./background/context-service";
import { createWatchService } from "./background/watch-service.ts";
import { createWatchMarksService } from "./background/watch-marks.ts";
import { createSidepanelService } from "./background/sidepanel-service";
import { isSidepanelMessage } from "./shared/sidepanel";
import {
  CDP_MODE_STORAGE_KEY,
  type CdpMode,
  createCdpDisabledError,
  isCdpDisabledError,
  loadCdpMode,
  normalizeCdpMode
} from "./shared/cdp-mode";
import { createTabOperationQueue } from "./background/tab-operation-queue";
import { installMockLibrary } from "./background/mock-library-service.ts";
import { handleUserStateCookieChange, handleUserStateMessage, observeUserStateTab } from "./background/user-state-service.ts";
import { executeLoginStateTask } from "./background/login-state-task.ts";
import { createTabTidyService } from "./background/tab-tidy-service.ts";
import { createResourceSearchService } from "./background/resource-search-service";
import { isUserStateMessage } from "./shared/user-state-messages";
import { isResourceSearchMessage } from "./shared/resource-search-messages";
import {
  normalizeMockScriptResult,
  type MockScriptInput,
  type MockScriptOutput
} from "./shared/mock-script";
import {
  type NetworkControlSettings,
  normalizeNetworkControlSettings,
  toCdpNetworkConditions
} from "./shared/network-controls";
import type { InitiatorStackFrame, RequestInitiator } from "./shared/network";
import {
  normalizeDeviceEmulationSettings,
  normalizeDeviceProfile,
  toDeviceMetricsOverrideParams,
  toTouchEmulationParams,
  toUserAgentOverrideParams,
  type AvailableViewportSize,
  type DeviceEmulationState
} from "./shared/device-emulation";
import {
  type DeviceEmulationMessage,
  type DeviceEmulationMessageResponse
} from "./shared/device-emulation-messages";

interface MockMessage {
  type:
    | "omem-net:enable-cdp-observer"
    | "omem-net:disable-cdp-observer"
    | "omem-net:get-initiator"
    | "omem-mock:get-status"
    | "omem-net:set-network-controls";
  tabId: number;
  controls?: NetworkControlSettings;
  method?: string;
  url?: string;
  pageUrl?: string;
}

interface MessageResponse {
  ok: boolean;
  error?: string;
  debuggerUnavailable?: boolean;
  cdpDisabled?: boolean;
  recoveryHint?: string;
  initiator?: RequestInitiator;
  mocked?: boolean;
  /** "cdp"：后台 Fetch 域在处理；"hook"：不用 CDP，由页面钩子处理。 */
  mode?: "cdp" | "hook";
}

interface MockScriptRunResponse {
  ok: boolean;
  result?: MockScriptOutput;
  error?: string;
}

interface FetchPausedEvent {
  frameId?: string;
  resourceType?: string;
  requestId: string;
  request: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    postData?: string;
  };
  responseStatusCode?: number;
  responseHeaders?: Array<{ name: string; value: string }>;
}

interface FetchBodyResult {
  body?: string;
  base64Encoded?: boolean;
}

interface NetworkRequestWillBeSentEvent {
  request: {
    method: string;
    url: string;
  };
  type?: string;
  documentURL?: string;
  initiator?: RawCdpInitiator;
}

interface RawCdpInitiator {
  type?: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: {
    callFrames?: Array<{
      functionName?: string;
      url?: string;
      lineNumber?: number;
      columnNumber?: number;
    }>;
    parent?: RawCdpInitiator["stack"];
  };
}

// 令牌（omem.connections）在 storage.local：每次 worker 启动先把它关给内容脚本，原因和版本边界见 storage-access.ts。
void restrictToTrustedContexts();

const DEBUGGER_VERSION = "1.3";
const MOCK_OFFSCREEN_URL = "mock-offscreen.html";
const DEVTOOLS_PANEL_PORT_NAME = "omem-devtools-panel";
const tabInitiators = new Map<number, Map<string, RequestInitiator>>();
const tabNetworkControls = new Map<number, NetworkControlSettings>();
const tabMockedRequests = new Map<number, Set<string>>();
const tabDeviceEmulations = new Map<number, DeviceEmulationState>();
const attachedTabs = new Set<number>();
/** CDP 开着时助手任务所在的标签页：Fetch 在请求阶段拦下写请求交给 bridge-gate 的 networkAllows（在 Mock 之前）。 */
const taskTabs = new Set<number>();
const debuggerAttachments = new Map<number, Promise<void>>();
const runDeviceOperation = createTabOperationQueue();
const simulatorService = createDeviceSimulatorService({ attachDebugger, sendDebuggerCommand, fetchPatterns: tab => mockFetchPatterns(mockTabs.entries(tab).length > 0 || taskTabs.has(tab)) });
const observedTabs = new Set<number>();
const deviceEmulationReplayTimers = new Map<number, ReturnType<typeof setTimeout>>();
const devtoolsPanelPorts = new Map<number, Set<chrome.runtime.Port>>();
let creatingOffscreenDocument: Promise<void> | null = null;
const resourceSearchService = createResourceSearchService({
  attachDebugger,
  sendDebuggerCommand,
  isCdpEnabled: () => cdpMode === "on"
});
const pickService = createPickService({
  attachDebugger,
  sendDebuggerCommand,
  isCdpEnabled: () => cdpMode === "on",
  releaseDebugger: (tabId) => maybeDetachDebugger(tabId)
});
const sidepanelService = createSidepanelService();
// 录制：webRequest、标签页的监听要在 service worker 启动时同步注册。
const recordingService = createRecordingService();
recordingService.install();
const diagnosticService = createDiagnosticService();
diagnosticService.install();
// 侧边栏顶部的「这一页」：侧边栏开着时，当前网页停留 3 秒后查 omem 里有什么（同样要同步注册监听）。
createContextService().install();
createWatchService().install();
// 登录态任务不碰页面，交后台登录态服务；其余都交给页面执行器（判定与租约在里面）。
const tabTidyService = createTabTidyService();
tabTidyService.install();
const browserBridge = createBridgeService((task, control) =>
  task.kind === "tabs-overview" || task.kind === "tabs-propose" ? tabTidyService.execute(task, control)
    : task.kind === "login-state" ? executeLoginStateTask(task, control, browserBridge) : browserActuator.execute(task, control));
const browserGate = createBridgeGate(browserBridge, {
  async watch(tab) {
    taskTabs.add(tab); await configureMockDebugger(tab);
    // 可信点击会真的打开系统的文件选择对话框；任务期间拦下（Page.fileChooserOpened 照样会来），文件走 upload 步骤交给页面。
    await sendDebuggerCommand(tab, "Page.enable").catch(() => undefined);
    await sendDebuggerCommand(tab, "Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => undefined);
  },
  async unwatch(tab) {
    if (!taskTabs.delete(tab)) return;
    nativeChoosers.delete(tab);
    if (attachedTabs.has(tab)) await sendDebuggerCommand(tab, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
    await configureMockDebugger(tab);
  }
});
// 上传步骤的文件：omem 派任务时换成的一次性地址，带通道令牌去取（upload-source.ts）。
// CDP 开着、任务标签页连着调试器时，点击、悬停、拖拽、按键、填写用 Input.* 发可信事件（cdp-input.ts）；其余照旧在页面里派合成事件。
const nativeChoosers = new Map<number, number>();
const browserActuator = createActuatorService(browserGate, createUploadSource(() => browserBridge.client.config()), tab => {
  if (!taskTabs.has(tab) || !attachedTabs.has(tab)) return undefined;
  const input = createCdpInput(<T = unknown>(method: string, params?: Record<string, unknown>) => sendDebuggerCommand<T>(tab, method, params));
  return async (aim, step) => {
    const started = Date.now();
    await performAim(input, aim, step, ms => new Promise(resolve => setTimeout(resolve, ms)));
    // 选择框事件在点击后很快到；稍等一下再看，晚到的就算了（页面钩子那条路还会再认一次）。
    await new Promise(resolve => setTimeout(resolve, 50));
    return { nativeChooser: (nativeChoosers.get(tab) ?? 0) >= started };
  };
});
browserGate.install();
browserBridge.onSitesChanged(taskId => browserGate.sitesChanged(taskId));
browserBridge.install();
// 助手正在操作的标签页顶上的胶囊（第几步、暂停、停下）：跟着任务状态画和撤
createAgentCapsuleService(browserBridge).install();
// 页面上观察的标记：侧边栏开着时（或管理页打开了“关着也显示”）在当前网页上画
createWatchMarksService().install();
const fallbackSimulatorTabs = new Set<number>();

// 「CDP 增强」开关：默认关闭。必须在第一次 attach 前读到，所以 attachDebugger 会等 cdpModeReady。
let cdpMode: CdpMode = "off";
const cdpModeReady = loadCdpMode().then((mode) => {
  cdpMode = mode;
});
const mockTabs = createMockTabService({
  isCdp: async () => { await cdpModeReady; return cdpMode === "on"; },
  configure: configureMockDebugger,
});
mockTabs.install();
// 管理页「Mock 集」：不跟标签页的清单、导入、存到 omem、删除，写完让各标签页重读。
installMockLibrary({ invalidate: () => mockTabs.invalidate() });
// 旧的“组 + 规则”已经没有界面编辑：不迁移，存着的两个键在安装或更新时删掉（页面钩子读到空的就什么都不做）。
chrome.runtime.onInstalled.addListener(() => void chrome.storage.local.remove(["omem.mockRules", "omem.mockGroups"]).catch(() => undefined));
const cdpMocks = createCdpMock({
  entries: mockTabs.entries, hit: mockTabs.cdpHit, encode: encodeBase64, decode: decodeBody,
  script: (script, input) => runMockScript({ script }, input),
  record: async (tab, event, result) => {
    rememberMockedRequest(tab, event.request.method, event.request.url);
    await recordingService.recordMock(tab, event.request, result, event.resourceType);
  },
});
let pageHookRefresh = Promise.resolve();
void refreshPageHooks();

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (CDP_MODE_STORAGE_KEY in changes) {
    cdpMode = normalizeCdpMode(changes[CDP_MODE_STORAGE_KEY].newValue);
    if (cdpMode === "off") void detachAllDebuggers();
    mockTabs.invalidate();
    void refreshPageHooks();
  }
  if (DIAGNOSTIC_CONSOLE_STORAGE_KEY in changes) void refreshPageHooks();
});

chrome.permissions.onAdded.addListener(() => void refreshPageHooks());
chrome.permissions.onRemoved.addListener(() => void refreshPageHooks());

// 侧边栏不随工具栏图标打开：图标仍然打开 popup，侧边栏由 popup 按钮、快捷键或页面里的工具条打开。
void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => undefined);
chrome.commands?.onCommand.addListener((command, tab) => {
  void sidepanelService.handleCommand(command, tab).catch(() => undefined);
  void pickService.handleCommand(command, tab).catch(() => undefined);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // 页面刷新或主文档重新加载后，部分站点会在初始化阶段读取 viewport/UA/touch；导航完成后重放一次设备模拟，避免刷新后状态半失效。
  if (changeInfo.status !== "complete" || !tabDeviceEmulations.has(tabId)) {
    return;
  }
  scheduleDeviceEmulationReplay(tabId);
});

// 离开模拟器外壳后释放它的覆盖，避免导航到普通页面仍携带模拟 UA/touch。
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (fallbackSimulatorTabs.has(tabId) && changeInfo.url && !changeInfo.url.startsWith(chrome.runtime.getURL("simulator.html"))) {
    fallbackSimulatorTabs.delete(tabId);
    void clearSimulatorFallback(tabId);
  }
  if (simulatorService.has(tabId) && changeInfo.url && !changeInfo.url.startsWith(chrome.runtime.getURL("simulator.html"))) {
    simulatorService.clear(tabId);
    void runDeviceOperation(tabId, () => disableDeviceEmulation(tabId)).catch(() => undefined);
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  simulatorService.clear(tabId);
  cdpMocks.clear(tabId);
  if (fallbackSimulatorTabs.delete(tabId)) void clearSimulatorFallback(tabId);
  pickService.clearTab(tabId);
  tabDeviceEmulations.delete(tabId);
  clearDeviceEmulationReplayTimer(tabId);
  tabInitiators.delete(tabId);
  tabNetworkControls.delete(tabId); tabMockedRequests.delete(tabId);
  observedTabs.delete(tabId); attachedTabs.delete(tabId);
  resourceSearchService.clearTab(tabId);
});

chrome.tabs.onActivated.addListener((activeInfo) => {
  // 用户切回已模拟 tab 时，Chrome 可能刚完成可视区域恢复；延迟重放可修正部分 compositor/viewport 状态不同步。
  if (!tabDeviceEmulations.has(activeInfo.tabId)) {
    return;
  }
  scheduleDeviceEmulationReplay(activeInfo.tabId);
});

chrome.windows.onBoundsChanged.addListener((window) => {
  // DevTools dock/undock 或关闭后会改变窗口内容区域，主动重放同窗口内的模拟 tab，尝试修正滚动区域和可视区域错位。
  if (typeof window.id !== "number") {
    return;
  }
  void replayDeviceEmulationsInWindow(window.id);
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== DEVTOOLS_PANEL_PORT_NAME) {
    return;
  }
  handleDevToolsPanelPort(port);
});

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  const messageType = (message as { type?: string } | null)?.type;
  if (messageType === "omem-device:configure-simulator") {
    const config = message as { profile?: unknown; orientation?: unknown };
    void cdpModeReady
      .then(() =>
        runDeviceOperation(sender.tab?.id ?? -1, async () => {
          if (cdpMode === "on") return simulatorService.configure(sender, config);
          const result = await configureSimulatorFallback(sender, config.profile);
          if (typeof sender.tab?.id === "number") fallbackSimulatorTabs.add(sender.tab.id);
          return result;
        })
      )
      .then(sendResponse)
      .catch((error) => sendResponse(toMessageResponse(error)));
    return true;
  }
  if (messageType === "omem-mock:hook-mocked") {
    const { method, url } = message as { method?: string; url?: string };
    if (typeof sender.tab?.id === "number" && method && url) rememberMockedRequest(sender.tab.id, method, url);
    return false;
  }
  if (messageType === "omem-mock:hook-run-script") {
    void runHookScript(sender, message as { ruleId?: string; input?: MockScriptInput })
      .then(sendResponse)
      .catch((error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    return true;
  }
  if (messageType === "omem-net:get-cdp-status") {
    // 注册与 CDP 设置一起异步更新；状态确认包含它的完成，调用方才可安全使用当前注入模式。
    void Promise.all([cdpModeReady, pageHookRefresh]).then(() => sendResponse({ ok: true, mode: cdpMode, attachedTabs: [...attachedTabs] }));
    return true;
  }
  if (isDiagnosticMessageType(messageType)) {
    void diagnosticService.handleMessage(message as DiagnosticMessage, sender).then(sendResponse).catch((error) => sendResponse(toMessageResponse(error)));
    return true;
  }
  if (recordingService.isMessage(message)) {
    void recordingService
      .handleMessage(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse(toMessageResponse(error)));
    return true;
  }
  if (isSidepanelMessage(message)) {
    void sidepanelService
      .handleMessage(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse(toMessageResponse(error)));
    return true;
  }
  if (pickService.isPickMessage(message)) {
    void pickService
      .handleMessage(message, sender)
      .then(sendResponse)
      .catch((error) => sendResponse(toMessageResponse(error)));
    return true;
  }
  if (isUserStateMessage(message)) {
    void handleUserStateMessage(message, sender)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse(toMessageResponse(error)));
    return true;
  }

  if (isResourceSearchMessage(message)) {
    void resourceSearchService
      .handleMessage(message)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse(toMessageResponse(error)));
    return true;
  }

  if (isDeviceEmulationRuntimeMessage(message)) {
    if (message.type === "omem-device:get-state") {
      sendResponse({
        ok: true,
        state: tabDeviceEmulations.get(message.tabId) ?? null
      });
      return false;
    }
    void runDeviceOperation(message.tabId, () => handleDeviceEmulationMessage(message))
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse(toMessageResponse(error)));
    return true;
  }

  if (!isMockMessage(message)) {
    return false;
  }

  void handleMessage(message)
    .then((result) => sendResponse(result))
    .catch((error) => sendResponse(toMessageResponse(error)));
  return true;
});

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (typeof source.tabId !== "number") {
    return;
  }
  const sessionId = (source as chrome.debugger.Debuggee & { sessionId?: string }).sessionId;
  simulatorService.handleEvent(source.tabId, sessionId, method, params);
  if (method === "Fetch.requestPaused") {
    void handleFetchPaused(source.tabId, params as FetchPausedEvent, sessionId).catch(() => undefined);
  }
  if (method === "Page.fileChooserOpened" && taskTabs.has(source.tabId)) nativeChoosers.set(source.tabId, Date.now());
  if (sessionId) return;
  if (method === "Network.requestWillBeSent") {
    rememberInitiator(source.tabId, params as NetworkRequestWillBeSentEvent);
  }
  resourceSearchService.handleDebuggerEvent(source.tabId, method, params);
});

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === "number") {
    // 任务进行中调试连接被断开（本人在提示条上点了取消、开了 DevTools 抢连接）：网络层那道闸没了，任务停下，不靠钩子硬撑。
    if (taskTabs.delete(source.tabId)) browserGate.networkLost(source.tabId);
    cdpMocks.clear(source.tabId);
    attachedTabs.delete(source.tabId);
    tabDeviceEmulations.delete(source.tabId);
    if (simulatorService.has(source.tabId)) {
      void chrome.runtime.sendMessage({ type: "omem-device:simulator-error", tabId: source.tabId, error: "模拟连接已断开，请点击应用并载入重新连接。" }).catch(() => undefined);
    }
    simulatorService.clear(source.tabId);
    clearDeviceEmulationReplayTimer(source.tabId);
    resourceSearchService.clearTab(source.tabId);
  }
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  void handleUserStateCookieChange(changeInfo).catch(() => undefined);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" && tab.url) {
    void observeUserStateTab(tabId, tab.url).catch(() => undefined);
  }
});

async function handleMessage(message: MockMessage): Promise<MessageResponse> {
  await cdpModeReady;
  if (message.type === "omem-net:enable-cdp-observer") {
    // 不用 CDP 时调用栈由页面钩子记录，这里什么都不连。
    if (cdpMode !== "on") return { ok: true, mode: "hook" };
    observedTabs.add(message.tabId);
    await attachDebugger(message.tabId);
    await sendDebuggerCommand(message.tabId, "Network.enable");
    return { ok: true, mode: "cdp" };
  }

  if (message.type === "omem-net:disable-cdp-observer") {
    observedTabs.delete(message.tabId);
    await maybeDetachDebugger(message.tabId);
    return { ok: true };
  }

  if (message.type === "omem-net:get-initiator") {
    return {
      ok: true,
      initiator: tabInitiators.get(message.tabId)?.get(requestKey(message.method ?? "", message.url ?? ""))
    };
  }

  if (message.type === "omem-mock:get-status") {
    return {
      ok: true,
      mocked: tabMockedRequests
        .get(message.tabId)
        ?.has(requestKey(message.method ?? "", message.url ?? "")) ?? false
    };
  }

  if (message.type === "omem-net:set-network-controls") {
    const controls = normalizeNetworkControlSettings(message.controls);
    if (cdpMode !== "on") {
      // 关闭时不记下这些设置：否则之后开启 CDP、做完别的事（如整页截图）也会因为它们一直连着调试器。
      tabNetworkControls.delete(message.tabId);
      // 禁用缓存、限速只能靠 CDP；关闭时只报告状态，不连接调试器。
      if (requiresNetworkControlDebugger(controls)) throw createCdpDisabledError("禁用缓存和网络限速");
      return { ok: true, mode: "hook" };
    }
    tabNetworkControls.set(message.tabId, controls);
    await applyNetworkControls(message.tabId, controls);
    await maybeDetachDebugger(message.tabId);
    return { ok: true };
  }

  return { ok: false, error: "Unknown message type." };
}

async function handleDeviceEmulationMessage(
  message: DeviceEmulationMessage
): Promise<DeviceEmulationMessageResponse> {
  if (message.type === "omem-device:get-state") {
    return {
      ok: true,
      state: tabDeviceEmulations.get(message.tabId) ?? null
    };
  }

  if (message.type === "omem-device:set") {
    const profile = normalizeDeviceProfile(message.profile);
    if (!profile) {
      return { ok: false, error: "设备配置无效，无法启用模拟。" };
    }
    const settings = normalizeDeviceEmulationSettings(message.settings);
    const state: DeviceEmulationState = {
      tabId: message.tabId,
      settings: {
        ...settings,
        enabled: true,
        profileId: profile.id
      },
      profile,
      appliedAt: Date.now(),
      source: message.source
    };
    await applyDeviceEmulation(state, message.availableSize);
    if (!attachedTabs.has(message.tabId)) throw createDebuggerError("Debugger detached while applying device emulation.");
    tabDeviceEmulations.set(message.tabId, state);
    return {
      ok: true,
      state
    };
  }

  if (message.type === "omem-device:refresh") {
    const state = tabDeviceEmulations.get(message.tabId);
    if (!state) {
      return { ok: true, state: null };
    }
    await applyDeviceEmulation(state, message.availableSize);
    const nextState = {
      ...state,
      appliedAt: Date.now()
    };
    tabDeviceEmulations.set(message.tabId, nextState);
    return { ok: true, state: nextState };
  }

  if (message.type === "omem-device:viewport-changed") {
    // DevTools 分界线拖动和 dock 开关不会触发 windows.onBoundsChanged，只能由面板侧 inspectedWindow 轮询发现。
    if (tabDeviceEmulations.has(message.tabId)) {
      scheduleDeviceEmulationReplay(message.tabId, 180);
    }
    return { ok: true, state: tabDeviceEmulations.get(message.tabId) ?? null };
  }

  if (message.type === "omem-device:disable") {
    const uaRecoveryRequired = await disableDeviceEmulation(message.tabId);
    return {
      ok: true,
      state: null,
      uaRecoveryRequired
    };
  }

  return { ok: false, error: "Unknown device emulation message type." };
}

function isMockMessage(value: unknown): value is MockMessage {
  if (!value || typeof value !== "object") {
    return false;
  }

  const type = (value as { type?: unknown }).type;
  return (
    type === "omem-net:enable-cdp-observer" ||
    type === "omem-net:disable-cdp-observer" ||
    type === "omem-net:get-initiator" ||
    type === "omem-mock:get-status" ||
    type === "omem-net:set-network-controls"
  );
}

function isDeviceEmulationRuntimeMessage(value: unknown): value is DeviceEmulationMessage {
  // background 分发使用本地字符串判断，避免共享 UI 类型文件变化影响 service worker 是否能响应设备消息。
  if (!value || typeof value !== "object") {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return (
    type === "omem-device:get-state" ||
    type === "omem-device:set" ||
    type === "omem-device:disable" ||
    type === "omem-device:refresh" ||
    type === "omem-device:viewport-changed"
  );
}

async function applyNetworkControls(tabId: number, controls: NetworkControlSettings): Promise<void> {
  if (!requiresNetworkControlDebugger(controls) && !attachedTabs.has(tabId)) {
    return;
  }

  await attachDebugger(tabId);
  await sendDebuggerCommand(tabId, "Network.enable");
  await sendDebuggerCommand(tabId, "Network.setCacheDisabled", {
    cacheDisabled: controls.disableCache
  });
  await sendDebuggerCommand(tabId, "Network.emulateNetworkConditions", {
    ...toCdpNetworkConditions(controls.throttlingProfile)
  });
}

async function applyDeviceEmulation(state: DeviceEmulationState, availableSize?: AvailableViewportSize): Promise<void> {
  // 设备模拟必须按 tabId 独立下发到 CDP，状态留在 background 内存中；DevTools 关闭不会触发清理。
  const metrics = toDeviceMetricsOverrideParams({
    profile: state.profile,
    settings: state.settings,
    availableSize
  });
  await attachDebugger(state.tabId);
  await sendDebuggerCommand(state.tabId, "Network.enable");
  await sendDebuggerCommand(state.tabId, "Emulation.setDeviceMetricsOverride", {
    ...metrics
  });
  await sendDebuggerCommand(state.tabId, "Emulation.setTouchEmulationEnabled", {
    ...toTouchEmulationParams(state.profile)
  });
  // DevTools 原生设备模式会把鼠标输入代理成触摸；普通 tab 无法完全复刻，但该 CDP 能力可尽量让鼠标输入发出 touch 事件。
  await sendDebuggerCommand(state.tabId, "Emulation.setEmitTouchEventsForMouse", {
    enabled: state.profile.touchEnabled && state.profile.maxTouchPoints > 0,
    configuration: "mobile"
  }).catch(() => undefined);
  await sendDebuggerCommand(state.tabId, "Emulation.setUserAgentOverride", {
    ...toUserAgentOverrideParams(state.profile)
  });
}

async function disableDeviceEmulation(tabId: number): Promise<boolean> {
  // 关闭时先停掉输入/UA 侧效果，再清 viewport metrics，避免清理过程中页面短暂处于“桌面布局 + 移动输入”的混合状态。
  const wasEnabled = tabDeviceEmulations.has(tabId);
  clearDeviceEmulationReplayTimer(tabId);
  if (!wasEnabled && !attachedTabs.has(tabId)) {
    return false;
  }

  let uaRecoveryRequired = false;
  try {
    if (attachedTabs.has(tabId)) {
      await sendDebuggerCommand(tabId, "Emulation.setTouchEmulationEnabled", { enabled: false });
      await sendDebuggerCommand(tabId, "Emulation.setEmitTouchEventsForMouse", { enabled: false }).catch(() => undefined);
      try {
        await sendDebuggerCommand(tabId, "Emulation.setUserAgentOverride", {
          userAgent: "",
          platform: ""
        });
      } catch {
        uaRecoveryRequired = true;
      }
      await sendDebuggerCommand(tabId, "Emulation.clearDeviceMetricsOverride");
      await sendDebuggerCommand(tabId, "Emulation.resetPageScaleFactor").catch(() => undefined);
    }
    tabDeviceEmulations.delete(tabId);
  } finally {
    // 关闭模拟时 DevTools 可能正在打开并争用 debugger，延后一拍释放可降低“关闭后 DevTools 弹出/页面异常”的概率。
    setTimeout(() => {
      void maybeDetachDebugger(tabId).catch(() => undefined);
    }, 0);
  }
  return uaRecoveryRequired;
}

async function replayDeviceEmulation(tabId: number): Promise<void> {
  await runDeviceOperation(tabId, () => replayDeviceEmulationNow(tabId));
}

// 在队列内读取当前状态，排在关闭之后的旧计时器不能重新启用模拟。
async function replayDeviceEmulationNow(tabId: number): Promise<void> {
  const state = tabDeviceEmulations.get(tabId);
  if (!state) {
    return;
  }
  try {
    await applyDeviceEmulation(state);
    if (!attachedTabs.has(tabId)) return;
    tabDeviceEmulations.set(tabId, {
      ...state,
      appliedAt: Date.now()
    });
  } catch {
    // 导航后的重放是稳定性增强，失败时保留原状态，由用户手动刷新/关闭时再看到具体 debugger 错误。
  }
}

function scheduleDeviceEmulationReplay(tabId: number, delayMs = 120): void {
  // 多个浏览器事件可能在 DevTools 关闭或窗口 resize 时连续触发，合并重放可降低 debugger 命令抖动。
  clearDeviceEmulationReplayTimer(tabId);
  deviceEmulationReplayTimers.set(
    tabId,
    setTimeout(() => {
      deviceEmulationReplayTimers.delete(tabId);
      void replayDeviceEmulation(tabId);
    }, delayMs)
  );
}

function scheduleDeviceEmulationReplaySequence(tabId: number, delays: number[]): void {
  // DevTools 关闭后 inspected page 的可视区域可能分多阶段恢复，串行补偿重放可覆盖用户反馈的关闭后溢出宽度问题。
  for (const delay of delays) {
    setTimeout(() => {
      if (tabDeviceEmulations.has(tabId)) {
        void replayDeviceEmulation(tabId);
      }
    }, delay);
  }
}

function clearDeviceEmulationReplayTimer(tabId: number): void {
  // 关闭模拟或 debugger detach 时必须取消延迟重放，避免已经关闭后又重新下发旧的设备 metrics。
  const timer = deviceEmulationReplayTimers.get(tabId);
  if (!timer) {
    return;
  }
  clearTimeout(timer);
  deviceEmulationReplayTimers.delete(tabId);
}

function handleDevToolsPanelPort(port: chrome.runtime.Port): void {
  let tabId: number | null = null;
  const handleMessage = (message: unknown): void => {
    const candidate = message as { type?: unknown; tabId?: unknown };
    if (candidate.type !== "omem-net:devtools-panel-connected" || typeof candidate.tabId !== "number") {
      return;
    }
    tabId = candidate.tabId;
    const ports = devtoolsPanelPorts.get(tabId) ?? new Set<chrome.runtime.Port>();
    ports.add(port);
    devtoolsPanelPorts.set(tabId, ports);
  };
  port.onMessage.addListener(handleMessage);
  port.onDisconnect.addListener(() => {
    port.onMessage.removeListener(handleMessage);
    if (tabId === null) {
      return;
    }
    const ports = devtoolsPanelPorts.get(tabId);
    ports?.delete(port);
    if (!ports?.size) {
      devtoolsPanelPorts.delete(tabId);
      // DevTools 关掉后不再需要调用栈观察，及时断开，Chrome 顶部的调试提示条随之消失。
      observedTabs.delete(tabId);
      const closedTabId = tabId;
      setTimeout(() => void maybeDetachDebugger(closedTabId).catch(() => undefined), 0);
    }
    if (tabDeviceEmulations.has(tabId)) {
      scheduleDeviceEmulationReplaySequence(tabId, [120, 400, 900]);
    }
  });
}

async function replayDeviceEmulationsInWindow(windowId: number): Promise<void> {
  // 窗口 bounds 事件没有 tabId，需要查询同窗口 tab 后只重放当前仍处于模拟状态的页面。
  try {
    const tabs = await chrome.tabs.query({ windowId });
    for (const tab of tabs) {
      if (typeof tab.id === "number" && tabDeviceEmulations.has(tab.id)) {
        scheduleDeviceEmulationReplay(tab.id);
      }
    }
  } catch {
    // bounds 变化重放只是稳定性增强，查询失败不影响已有模拟状态。
  }
}

function requiresNetworkControlDebugger(controls: NetworkControlSettings): boolean {
  return controls.disableCache || controls.throttlingProfile !== "none";
}

async function handleFetchPaused(tabId: number, event: FetchPausedEvent, sessionId?: string): Promise<void> {
  // OOPIF 的 requestId 属于子 session，正文读取和继续响应必须送回同一 session。
  const send = <T = unknown>(method: string, params?: Record<string, unknown>) => sendDebuggerCommand<T>(tabId, method, params, sessionId);
  const resume = () => continueRequest(tabId, event.requestId, sessionId);
  // 助手任务的标签页：写请求在请求阶段先过 bridge-gate（判定在 Mock 之前，和页面钩子的顺序一致）；不放行就在浏览器里拦下。
  if (taskTabs.has(tabId) && event.responseStatusCode === undefined && !(event as { responseErrorReason?: string }).responseErrorReason &&
    !(await browserGate.networkAllows(tabId, event.request, event.resourceType).catch(() => false))) {
    await send("Fetch.failRequest", { requestId: event.requestId, errorReason: "BlockedByClient" }).catch(() => undefined);
    return;
  }
  const embeddingHeaders = await simulatorService.responseHeaders(tabId, event, sessionId).catch(() => undefined);
  if (embeddingHeaders) event = { ...event, responseHeaders: embeddingHeaders };
  if (await cdpMocks.paused(tabId, event, sessionId, send)) return;
  // Mock 集没有接管的请求：只有模拟器要去掉嵌入限制时改响应头，其余原样继续。
  {
    if (embeddingHeaders && event.responseStatusCode !== undefined) {
      // Chromium 会缓存已解析的 frame-ancestors；continueResponse 虽然成功改头，仍会按旧策略拒绝嵌入。
      // 仅对确实需要去掉嵌入指令的主内页重新提供原正文，其他响应继续流式传输。
      try {
        const redirect = event.responseStatusCode >= 300 && event.responseStatusCode < 400;
        const body = redirect ? undefined : await send<FetchBodyResult>("Fetch.getResponseBody", { requestId: event.requestId });
        await send("Fetch.fulfillRequest", {
          requestId: event.requestId, responseCode: event.responseStatusCode,
          responseHeaders: embeddingHeaders.filter((header) => !["content-length", "content-encoding", "transfer-encoding"].includes(header.name.toLowerCase())),
          ...(body ? { body: body.base64Encoded ? body.body : encodeBase64(body.body ?? "") } : {})
        });
      } catch { await resume(); }
    } else {
      await resume();
    }
  }
}

async function runMockScript(rule: { script: string }, input: MockScriptInput): Promise<MockScriptOutput> {
  await ensureMockOffscreenDocument();

  const response = (await chrome.runtime.sendMessage({
    type: "omem-mock:run-script",
    id: crypto.randomUUID(),
    script: rule.script,
    input
  })) as MockScriptRunResponse | undefined;

  if (!response?.ok) {
    throw new Error(response?.error ?? "Mock script failed.");
  }

  return normalizeMockScriptResult(response.result, {
    status: input.response.status,
    headers: input.response.headers,
    body: input.response.body
  });
}

async function ensureMockOffscreenDocument(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) {
    return;
  }

  creatingOffscreenDocument ??= chrome.offscreen
    .createDocument({
      url: MOCK_OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.IFRAME_SCRIPTING],
      justification: "Run omem mock scripts in an isolated sandbox iframe."
    })
    .finally(() => {
      creatingOffscreenDocument = null;
    });

  await creatingOffscreenDocument;
}

async function attachDebugger(tabId: number): Promise<void> {
  await cdpModeReady;
  // 唯一的连接入口：CDP 关闭时一律拒绝，回复里带 cdpDisabled，界面显示「需要开启 CDP 增强」。
  if (cdpMode !== "on") {
    throw createCdpDisabledError();
  }
  if (attachedTabs.has(tabId)) {
    return;
  }
  // Mock、设备和网络观察可能同时申请连接，合并在途 attach，避免第二个调用报 already attached。
  const pending = debuggerAttachments.get(tabId);
  if (pending) return pending;
  const attachment = new Promise<void>((resolve, reject) => {
    chrome.debugger.attach({ tabId }, DEBUGGER_VERSION, () => {
      const error = chrome.runtime.lastError;
      if (error) {
        reject(createDebuggerError(error.message));
        return;
      }
      attachedTabs.add(tabId);
      resolve();
    });
  });
  debuggerAttachments.set(tabId, attachment);
  try { await attachment; } finally { debuggerAttachments.delete(tabId); }
}

async function detachDebugger(tabId: number): Promise<void> {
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

async function maybeDetachDebugger(tabId: number): Promise<void> {
  const controls = tabNetworkControls.get(tabId);
  if (
    mockTabs.entries(tabId).length > 0 ||
    taskTabs.has(tabId) ||
    observedTabs.has(tabId) ||
    tabDeviceEmulations.has(tabId) ||
    simulatorService.has(tabId) ||
    runDeviceOperation.has(tabId) ||
    resourceSearchService.hasActiveTab(tabId) ||
    (controls ? requiresNetworkControlDebugger(controls) : false)
  ) {
    return;
  }
  await detachDebugger(tabId);
}

async function continueRequest(tabId: number, requestId: string, sessionId?: string): Promise<void> {
  await sendDebuggerCommand(tabId, "Fetch.continueRequest", { requestId }, sessionId);
}

async function sendDebuggerCommand<T = unknown>(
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

function decodeBody(result: FetchBodyResult): string {
  if (!result.body) {
    return "";
  }
  if (!result.base64Encoded) {
    return result.body;
  }
  const binary = atob(result.body);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function rememberInitiator(tabId: number, event: NetworkRequestWillBeSentEvent): void {
  const initiator = normalizeCdpInitiator(event.initiator);
  if (!initiator) {
    return;
  }
  const initiators = tabInitiators.get(tabId) ?? new Map<string, RequestInitiator>();
  initiators.set(requestKey(event.request.method, event.request.url), initiator);
  tabInitiators.set(tabId, initiators);
}

function rememberMockedRequest(tabId: number, method: string, url: string): void {
  const mockedRequests = tabMockedRequests.get(tabId) ?? new Set<string>();
  const key = requestKey(method, url);
  mockedRequests.delete(key);
  mockedRequests.add(key);
  if (mockedRequests.size > 400) mockedRequests.delete(mockedRequests.values().next().value!);
  tabMockedRequests.set(tabId, mockedRequests);
}

function normalizeCdpInitiator(initiator: RawCdpInitiator | undefined): RequestInitiator | null {
  if (!initiator) {
    return null;
  }
  return {
    type: initiator.type ?? "unknown",
    url: initiator.url ?? "",
    lineNumber: toNullableNumber(initiator.lineNumber),
    columnNumber: toNullableNumber(initiator.columnNumber),
    stack: flattenStackFrames(initiator.stack)
  };
}

function flattenStackFrames(stack: RawCdpInitiator["stack"] | undefined): InitiatorStackFrame[] {
  if (!stack) {
    return [];
  }
  return [
    ...(stack.callFrames ?? []).map((frame) => ({
      functionName: frame.functionName || "(anonymous)",
      url: frame.url ?? "",
      lineNumber: toNullableNumber(frame.lineNumber),
      columnNumber: toNullableNumber(frame.columnNumber)
    })),
    ...flattenStackFrames(stack.parent)
  ];
}

function requestKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${url}`;
}

function toNullableNumber(value: number | undefined): number | null {
  return typeof value === "number" ? value : null;
}

function toMessageResponse(error: unknown): MessageResponse {
  if (isCdpDisabledError(error)) {
    return { ok: false, error: error.message, cdpDisabled: true };
  }
  if (isDebuggerUnavailableError(error)) {
    return {
      ok: false,
      error: error.message,
      debuggerUnavailable: true,
      recoveryHint: debuggerRecoveryHint(error.message)
    };
  }

  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error)
  };
}

function createDebuggerError(message: string | undefined): Error {
  const error = new Error(message || "Debugger is unavailable.");
  if (isDebuggerUnavailableMessage(error.message)) {
    error.name = "DebuggerUnavailableError";
  }
  return error;
}

function isDebuggerUnavailableError(error: unknown): error is Error {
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

function debuggerRecoveryHint(message: string): string {
  const normalized = message.toLowerCase();
  if (normalized.includes("another debugger")) {
    return "请关闭其他正在调试该页面的工具或扩展，然后切回 DevTools 的「omem」面板重试。";
  }

  return "请在 chrome://extensions 重新加载「omem 助手」扩展，刷新被检查页面，重新打开 DevTools；Chrome 出现调试器访问提示时选择「允许」。";
}

async function detachAllDebuggers(): Promise<void> {
  // 关闭 CDP 增强：清掉所有依赖调试器的状态并断开，提示条立刻消失。
  observedTabs.clear();
  tabDeviceEmulations.clear();
  for (const tabId of [...attachedTabs]) {
    simulatorService.clear(tabId);
    resourceSearchService.clearTab(tabId);
    clearDeviceEmulationReplayTimer(tabId);
    await detachDebugger(tabId).catch(() => undefined);
  }
}

function refreshPageHooks(): Promise<void> {
  // 设置和授权可能接连变化。串行读最新状态，旧注册不会在新注册之后写回。
  pageHookRefresh = pageHookRefresh.then(async () => {
    await syncPageHookRegistration(await loadDiagnosticConsole());
  }).catch(() => undefined);
  return pageHookRefresh;
}

async function runHookScript(sender: chrome.runtime.MessageSender, message: { ruleId?: string; input?: MockScriptInput }): Promise<{ ok: boolean; result?: MockScriptOutput; error?: string }> {
  // 只按 id 取 storage 里的规则：页面能伪造这条消息，但只能跑本人写好的脚本。
  const tab = sender.tab?.id;
  if (tab == null || !message.input || !mockTabs.enabled(tab)) return { ok: false };
  if (sender.url && sender.tab?.url && new URL(sender.url).origin === new URL(sender.tab.url).origin) {
    const entry = matchMockInterface(mockTabs.entries(tab), message.input.request);
    if (entry?.variant.script && scriptKey(entry) === message.ruleId) return { ok: true, result: await runMockScript({ script: entry.variant.script }, message.input) };
  }
  return { ok: false, error: "Mock 变体不存在或已停用。" };
}

/** 切换总开关、场景或 CDP 时重配 Fetch，不要求 DevTools 面板常驻。 */
async function configureMockDebugger(tab: number) {
  await cdpModeReady;
  if (cdpMode !== "on") return;
  if (mockTabs.entries(tab).length > 0 || taskTabs.has(tab)) {
    await attachDebugger(tab);
    await sendDebuggerCommand(tab, "Fetch.enable", mockFetchPatterns(true));
  } else if (attachedTabs.has(tab)) {
    if (!simulatorService.has(tab)) await sendDebuggerCommand(tab, "Fetch.disable").catch(() => undefined);
    await maybeDetachDebugger(tab);
  }
}
