import { captureVisible } from "../capture-visible.ts";
import { createRecordingNetwork } from "./recording-network.ts";
import { injectPageBridge } from "../page-hook-registration.ts";
import { HOOK_RECORDING_SYNC } from "../../shared/network/page-hook-protocol.ts";
import { CDP_MODE_STORAGE_KEY, loadCdpMode } from "../../shared/network/cdp-mode.ts";
import { DEFAULT_RECORD_OVERLAY, loadRecordOverlay, RECORD_OVERLAY_STORAGE_KEY } from "../../shared/recording/record-overlay.ts";
import {
  mergesWith, wantsBody, BODY_LIMIT,
  redactUrl,
  type RecordedStep,
  type RecordingSession,
  type StepAction,
} from "../../shared/recording/recording";
import { isRecordMessage, RECORD_CHANGED_MESSAGE, type RecordMessage, type RecordResponse } from "../../shared/recording/recording-messages";
import { RECORD_CAPTURE_MESSAGE, RECORD_PAGE_STATE_MESSAGE, type RecordPageState } from "../../shared/recording/recording-messages";
import * as store from "../../shared/recording/recording-store";

// 录制的后台部分：在被录的标签页里注入记录脚本、把动作写成步骤、用 chrome.webRequest 记请求（只观察，不拦截，
// 不用调试器）、每步截一张可视区、工具栏图标上显示 REC。DevTools 页面开着时会把带响应体的记录送过来，在这里合并。
// service worker 随时会被回收：每个事件都直接写 IndexedDB（recording-store），醒来时读回当前录制；
// 还没读回时到的 webRequest 事件先排队，读回后再处理。

const RECORDER_FILE = "inject/recorder.js";
// 和「选择」的截图共用 captureVisibleTab 每秒 2 次的上限：录制最多每 1.1 秒一张。
const SHOT_INTERVAL_MS = 1100;
const SHOT_DELAY_MS = 450;
const MAX_SHOTS = 200;
const SHOT_WIDTH = 1280;

export function createRecordingService() {
  let session: RecordingSession | null = null;
  let loaded = false;
  const waiting: Array<() => void> = [];
  const ready = store
    .getSession()
    .then(async (stored) => {
      session = stored;
      if (stored) await network.restore();
      if (stored?.status === "recording") void setBadge(true);
    })
    .catch(() => undefined)
    .finally(() => {
      loaded = true;
      for (const run of waiting.splice(0)) run();
      if (session) void Promise.all(session.tabIds.map(syncBodies));
    });

  const lastUrl = new Map<number, string>();
  const lastStepByTab = new Map<number, RecordedStep>();
  const visitTimers = new Map<number, ReturnType<typeof setTimeout>>();
  let recordingPeriod = new AbortController();
  let lastShot = 0;
  let shots = 0;
  let stepOrder = 0;
  let changedTimer: ReturnType<typeof setTimeout> | undefined;

  const whenReady = (run: () => void) => (loaded ? run() : void waiting.push(run));
  const recording = (tabId?: number) => session?.status === "recording" && (tabId === undefined || session.tabIds.includes(tabId));
  const network = createRecordingNetwork(() => session, (tabId) => !!recording(tabId), whenReady, changed);

  /** 通知所有 frame 的桥重新查询状态；等桥答复后开始 / 停止消息才完成。 */
  async function syncBodies(tabId: number): Promise<void> {
    await chrome.tabs.sendMessage(tabId, { type: HOOK_RECORDING_SYNC }).catch(() => undefined);
  }

  async function prepareHook(tabId: number): Promise<void> {
    if (await loadCdpMode() === "on") return;
    // 注册的内容脚本只影响后续导航；已打开的授权页面从这里补注入，两个脚本各自去重。
    await injectPageBridge(tabId).catch(() => undefined);
    await syncBodies(tabId);
  }

  /** 通知侧栏刷新；连续的变化 300 毫秒内只发一次。 */
  function changed(): void {
    if (changedTimer) return;
    changedTimer = setTimeout(() => {
      changedTimer = undefined;
      void chrome.runtime.sendMessage({ type: RECORD_CHANGED_MESSAGE }).catch(() => undefined);
      void pushPageState();
    }, 300);
  }

  // ---------- 页面上的控制条（inject/recorder.ts 画，设置在 shared/recording/record-overlay.ts） ----------

  /** 控制条要的状态：在不在录、开始时间、记了几步（步数读库，和侧边栏数的是同一份），连同管理页的控制条、红框开关。 */
  async function pageState(tabId?: number): Promise<RecordPageState> {
    const live = !!recording(tabId);
    const [steps, overlay] = await Promise.all([
      live ? store.listSteps().then(list => list.length).catch(() => 0) : 0,
      loadRecordOverlay(chrome.storage.local).catch(() => ({ ...DEFAULT_RECORD_OVERLAY }))
    ]);
    return { recording: live, startedAt: live ? session!.startedAt : null, steps, overlay };
  }

  /** 录制状态变了：推给每个被录的标签页（录制脚本没注入的页面收不到，忽略）。和侧边栏的通知一样 300 毫秒合一次。 */
  async function pushPageState(): Promise<void> {
    const tabs = session?.tabIds ?? [];
    if (!tabs.length) return;
    const state = await pageState();
    for (const tabId of tabs) {
      void chrome.tabs.sendMessage(tabId, { type: RECORD_PAGE_STATE_MESSAGE, ...state, recording: state.recording && !!recording(tabId) }).catch(() => undefined);
    }
  }

  /**
   * 截一步的图之前让页面把控制条和红框藏起来（录制脚本藏好、等两帧才回复），截完放回来。
   * 页面没回（脚本没注入、页面在换）也照样截；放回来的消息丢了，录制脚本自己 2 秒后放回。
   */
  async function setPageOverlayHidden(tabId: number, hidden: boolean): Promise<void> {
    await chrome.tabs.sendMessage(tabId, { type: RECORD_CAPTURE_MESSAGE, hidden }).catch(() => undefined);
  }

  async function setBadge(on: boolean): Promise<void> {
    await chrome.action.setBadgeText({ text: on ? "REC" : "" }).catch(() => undefined);
    if (on) await chrome.action.setBadgeBackgroundColor({ color: "#d93025" }).catch(() => undefined);
  }

  /** 在标签页里注入记录脚本并开始记；页面每次加载完都要再来一次（注入的脚本不跨页面）。 */
  async function inject(tabId: number): Promise<boolean> {
    try {
      await prepareHook(tabId);
      await chrome.scripting.executeScript({ target: { tabId }, files: [RECORDER_FILE] });
      await chrome.scripting.executeScript({ target: { tabId }, func: () => (window as unknown as { __omemRecorder?: { start(): void } }).__omemRecorder?.start() });
      return true;
    } catch {
      return false;
    }
  }

  async function stopIn(tabId: number): Promise<void> {
    await syncBodies(tabId);
    await chrome.scripting
      .executeScript({ target: { tabId }, func: () => (window as unknown as { __omemRecorder?: { stop(): void } }).__omemRecorder?.stop() })
      .catch(() => undefined);
  }

  // ---------- 步骤 ----------

  // 接着录时 session 和 tabId 都不变。停录时让这一段排队的截图和换页回调失效。
  function cancelPending() {
    recordingPeriod.abort();
    recordingPeriod = new AbortController();
    for (const timer of visitTimers.values()) clearTimeout(timer);
    visitTimers.clear();
    // 取消尚未用到的截图名额，仍与刚截的图保持间隔。
    lastShot = Math.min(lastShot, Date.now());
  }

  async function addStep(tabId: number, kind: RecordedStep["kind"], action: StepAction, at: number): Promise<RecordedStep> {
    const previous = lastStepByTab.get(tabId);
    const next = { at, tabId, kind, action };
    const step: RecordedStep = mergesWith(previous, next) ? { ...previous!, at, action: { ...previous!.action, ...action } } : { id: crypto.randomUUID(), order: ++stepOrder, ...next };
    await store.putStep(step);
    lastStepByTab.set(tabId, step);
    changed();
    return step;
  }

  /** 截图缩到 1280 宽以内的 JPEG：一次录制几十张，原图太大。 */
  async function shrink(dataUrl: string): Promise<Blob> {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width <= SHOT_WIDTH) {
      bitmap.close();
      return blob;
    }
    const ratio = SHOT_WIDTH / bitmap.width;
    const canvas = new OffscreenCanvas(SHOT_WIDTH, Math.max(1, Math.round(bitmap.height * ratio)));
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return canvas.convertToBlob({ type: "image/jpeg", quality: 0.72 });
  }

  /**
   * 给一步截可视区：等页面反应一下再截；只截正在显示的标签页（captureVisibleTab 截的是窗口里显示的那个），
   * 太密时跳过（等超过 3 秒就不截了），一次录制最多 200 张。
   */
  function shootSoon(step: RecordedStep, signal: AbortSignal, delay = SHOT_DELAY_MS): void {
    if (signal.aborted || shots >= MAX_SHOTS || !recording(step.tabId)) return;
    setTimeout(() => void shoot(step.id, step.tabId, signal).catch(() => undefined), delay);
  }

  async function shoot(stepId: string, tabId: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !recording(tabId)) return;
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (signal.aborted || !tab?.active || typeof tab.windowId !== "number") return;
    const wait = lastShot + SHOT_INTERVAL_MS - Date.now();
    if (wait > 3000) return;
    lastShot = Math.max(Date.now(), lastShot + SHOT_INTERVAL_MS);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    if (signal.aborted) return;
    // 截图失败或排队期间停止也要恢复控制条和红框。
    await setPageOverlayHidden(tabId, true);
    const dataUrl = await captureVisible(tabId, tab.windowId, { format: "jpeg", quality: 72 }, tab.url, signal)
      .finally(() => setPageOverlayHidden(tabId, false));
    if (signal.aborted) return;
    const blob = await shrink(dataUrl);
    const updated = await store.putStepImage(stepId, blob, signal);
    if (!updated || signal.aborted) return;
    if (lastStepByTab.get(tabId)?.id === stepId) lastStepByTab.set(tabId, updated);
    shots += 1;
    changed();
  }

  /** 页面地址变了（跳转、前端路由）：记一步“打开页面”；同一个地址重新加载不算。 */
  function scheduleVisit(tabId: number): void {
    const { signal } = recordingPeriod;
    clearTimeout(visitTimers.get(tabId));
    visitTimers.set(
      tabId,
      setTimeout(async () => {
        visitTimers.delete(tabId);
        if (!recording(tabId)) return;
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (signal.aborted || !tab?.url || !/^(https?|file):/.test(tab.url)) return;
        const url = redactUrl(tab.url);
        if (lastUrl.get(tabId) === url) return;
        lastUrl.set(tabId, url);
        const step = await addStep(tabId, "action", { kind: "navigate", url, title: tab.title ?? "" }, Date.now());
        if (tab.status === "complete") shootSoon(step, signal, 200);
      }, 700)
    );
  }

  // ---------- 消息 ----------

  async function start(goal: string, tabId: number): Promise<RecordResponse> {
    if (session?.status === "recording") return { ok: false, error: "已经在录制。" };
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.url || !/^(https?|file):/.test(tab.url)) return { ok: false, error: "浏览器内置页面和扩展商店不能录制，先切到要录的网页。" };
    if (!(await chrome.permissions.contains({ origins: ["<all_urls>"] }))) return { ok: false, needsPermission: true, error: "录制要读页面和请求，需要授权所有网站。" };
    await network.flush();
    await store.clearRecording();
    session = { id: crypto.randomUUID(), goal, tabIds: [tabId], startedAt: Date.now(), status: "recording", startUrl: redactUrl(tab.url), startTitle: tab.title ?? "", requests: 0, bodies: 0 };
    await store.putSession(session);
    network.clear();
    lastStepByTab.clear();
    lastUrl.clear();
    lastUrl.set(tabId, redactUrl(tab.url));
    shots = 0;
    if (!(await inject(tabId))) {
      await store.clearRecording();
      session = null;
      await syncBodies(tabId);
      return { ok: false, needsPermission: true, error: "没能在这个页面里开始记录：确认已授权所有网站，或刷新页面后再试。" };
    }
    await setBadge(true);
    changed();
    return { ok: true };
  }

  async function addTab(tabId: number): Promise<RecordResponse> {
    if (!session || session.status !== "recording") return { ok: false, error: "没有在录制。" };
    if (!session.tabIds.includes(tabId)) {
      session.tabIds = [...session.tabIds, tabId];
      await store.putSession(session);
    }
    const ok = await inject(tabId);
    scheduleVisit(tabId);
    changed();
    return ok ? { ok: true } : { ok: false, error: "这个标签页不能录制（浏览器内置页面或没有权限）。" };
  }

  async function stop(): Promise<RecordResponse> {
    if (!session) return { ok: false, error: "没有在录制。" };
    cancelPending();
    session.status = "stopped";
    session.stoppedAt = Date.now();
    network.stop();
    await network.flush();
    await store.putSession(session);
    await Promise.all(session.tabIds.map(stopIn));
    await setBadge(false);
    changed();
    return { ok: true };
  }

  async function resume(): Promise<RecordResponse> {
    if (!session) return { ok: false, error: "没有可以继续的录制。" };
    session.status = "recording";
    session.bodyStartedAt = Date.now();
    session.stoppedAt = undefined;
    await store.putSession(session);
    await Promise.all(session.tabIds.map(inject));
    await setBadge(true);
    changed();
    return { ok: true };
  }

  async function discard(): Promise<RecordResponse> {
    const tabs = session?.tabIds ?? [];
    cancelPending();
    session = null;
    await network.flush();
    network.clear();
    lastStepByTab.clear();
    await store.clearRecording();
    await Promise.all(tabs.map(stopIn));
    await setBadge(false);
    changed();
    return { ok: true };
  }

  /** 标记用的标签页：指定的、当前显示的被录标签页，或第一个被录的。 */
  async function markTab(tabId?: number): Promise<number | null> {
    if (!session) return null;
    if (typeof tabId === "number" && session.tabIds.includes(tabId)) return tabId;
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return typeof active?.id === "number" && session.tabIds.includes(active.id) ? active.id : session.tabIds[0] ?? null;
  }

  async function point(tabId?: number): Promise<RecordResponse> {
    const target = await markTab(tabId);
    if (target === null || !recording()) return { ok: false, error: "录制中才能指出元素。" };
    if (!(await inject(target))) return { ok: false, error: "这个页面不能指出元素。" };
    await chrome.tabs.update(target, { active: true }).catch(() => undefined);
    await chrome.scripting
      .executeScript({ target: { tabId: target }, func: () => (window as unknown as { __omemRecorder?: { point(): void } }).__omemRecorder?.point() })
      .catch(() => undefined);
    return { ok: true };
  }

  async function mark(note: string, element: StepAction | null, tabId?: number): Promise<RecordResponse> {
    const { signal } = recordingPeriod;
    const target = await markTab(tabId);
    if (target === null || !recording()) return { ok: false, error: "录制中才能加标记。" };
    const tab = await chrome.tabs.get(target).catch(() => null);
    if (signal.aborted) return { ok: false, error: "录制中才能加标记。" };
    const action: StepAction = { ...(element ?? {}), kind: "mark", note: note.trim().slice(0, 2000), url: element?.url ? redactUrl(element.url) : tab?.url ? redactUrl(tab.url) : undefined, title: element?.title ?? tab?.title };
    const step = await addStep(target, "mark", action, Date.now());
    shootSoon(step, signal, 50);
    return { ok: true };
  }

  async function deleteStep(id: string): Promise<RecordResponse> {
    await store.deleteStep(id);
    for (const [tabId, step] of lastStepByTab) if (step.id === id) lastStepByTab.delete(tabId);
    changed();
    return { ok: true };
  }

  async function handleMessage(message: RecordMessage, sender: chrome.runtime.MessageSender): Promise<RecordResponse> {
    await ready;
    switch (message.type) {
      case "omem-record:hook-state": {
        const tabId = sender.tab?.id;
        const cdpOff = await loadCdpMode() === "off";
        const tapBodies = cdpOff && typeof tabId === "number" && !!recording(tabId);
        return { ok: true, tapBodies, sessionId: tapBodies ? session!.id : null, since: tapBodies ? session!.bodyStartedAt ?? session!.startedAt : null };
      }
      case "omem-record:hook-body": {
        const tabId = sender.tab?.id;
        return { ok: typeof tabId === "number" && await loadCdpMode() === "off" && await network.takeHook(tabId, message.json) };
      }
      case "omem-record:state":
        return { ok: true, session };
      case "omem-record:start":
        return start(message.goal, message.tabId);
      case "omem-record:add-tab":
        return addTab(message.tabId);
      case "omem-record:stop":
        return stop();
      case "omem-record:resume":
        return resume();
      case "omem-record:discard":
        // 上传回执可能属于另一窗口早已放弃的录制，不清掉新录制或刚续录的内容。
        if (message.expected && (!await store.matchesRecording(message.expected) || session?.id !== message.expected.id || session.status !== "stopped")) {
          return { ok: false, error: "录制已变化，保留当前内容。" };
        }
        return discard();
      case "omem-record:set-goal":
        if (message.sessionId && message.sessionId !== session?.id) return { ok: false, error: "录制已变化。" };
        if (session) {
          session.goal = message.goal.slice(0, 2000);
          await store.putSession(session);
        }
        return { ok: true };
      case "omem-record:point":
        return point(message.tabId);
      case "omem-record:mark":
        return mark(message.note, message.element, message.tabId);
      case "omem-record:delete-step":
        return deleteStep(message.id);
      case "omem-record:keepalive":
        return { ok: true };
      case "omem-record:event": {
        const tabId = sender.tab?.id;
        // 只认被录的标签页的顶层页面
        if (typeof tabId !== "number" || !recording(tabId) || sender.frameId) return { ok: false };
        const { signal } = recordingPeriod;
        const { at, ...action } = message.event;
        const step = await addStep(tabId, "action", { ...action, url: action.url ? redactUrl(action.url) : undefined }, at);
        if (action.kind !== "input") shootSoon(step, signal);
        return { ok: true };
      }
      case "omem-record:pointed":
        // 侧栏直接收这条消息（内容脚本的消息会发到扩展的每个页面），后台不用转
        return { ok: true };
      case "omem-record:har":
        await network.takeHar(message.tabId, message.entries);
        return { ok: true };
      case "omem-record:page-state":
        // 只答被录的标签页的顶层页面
        return { ok: true, ...(await pageState(sender.frameId ? -1 : sender.tab?.id ?? -1)) };
      default:
        return { ok: false, error: "未知的录制消息。" };
    }
  }

  /** 监听必须在 service worker 启动时同步注册，醒来时第一个事件才不会丢。 */
  function install(): void {
    network.install();
    // storage.local 只对扩展自己的页面开放（storage-access.ts），页面里的脚本收不到它的 onChanged，由这里代听：
    // CDP 开关决定页面钩子要不要交正文，变了让被录页面的桥重新问；控制条、红框的开关变了把整份状态重推给录制脚本。
    // 只有被录的标签页会拿到 tapBodies 为真、只有它们注入了录制脚本，所以只发给 session.tabIds。
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      const cdp = CDP_MODE_STORAGE_KEY in changes;
      const overlay = RECORD_OVERLAY_STORAGE_KEY in changes;
      if (!cdp && !overlay) return;
      whenReady(() => {
        if (!session) return;
        if (cdp) void Promise.all(session.tabIds.map(syncBodies));
        if (overlay) void pushPageState();
      });
    });
    chrome.tabs.onUpdated.addListener((tabId, info) =>
      whenReady(() => {
        if (!recording(tabId)) return;
        // 新页面加载完：注入的脚本不跨页面，再注入一次
        if (info.status === "complete") void inject(tabId);
        if (info.url || info.status === "complete" || info.title) scheduleVisit(tabId);
      })
    );
    // 从被录的页面打开的新标签页（新窗口、target=_blank）一起录
    chrome.tabs.onCreated.addListener((tab) =>
      whenReady(() => {
        if (!session || !recording() || typeof tab.id !== "number" || typeof tab.openerTabId !== "number" || !session.tabIds.includes(tab.openerTabId)) return;
        session.tabIds = [...session.tabIds, tab.id];
        void store.putSession(session).then(() => syncBodies(tab.id!)).catch(() => undefined);
        changed();
      })
    );
  }

  return {
    async recordMock(tab: number, req: { method: string; url: string }, output: { status: number; headers: Record<string, string>; body: string }, resource?: string) {
      await ready;
      if (!session || !recording(tab) || (resource !== "XHR" && resource !== "Fetch")) return;
      const mimeType = new Headers(output.headers).get("content-type") ?? "";
      if (!wantsBody(resource, mimeType)) return;
      await network.takeHook(tab, JSON.stringify({ sessionId: session.id, method: req.method, url: req.url, at: Date.now(),
        status: output.status, mimeType, type: resource, body: output.body.slice(0, BODY_LIMIT), truncated: output.body.length > BODY_LIMIT, mocked: true }));
    },
    install,
    isMessage: isRecordMessage,
    handleMessage: (message: unknown, sender: chrome.runtime.MessageSender) => handleMessage(message as RecordMessage, sender)
  };
}
