import { ACTIVE_CONNECTION_STORAGE_KEY, CONNECTIONS_STORAGE_KEY, normalizeConnections, resolveEndpoint } from "../../shared/connections.ts";
import { ASSISTANT_SITES_STORAGE_KEY, addAssistantSite, loadAssistantSites, saveAssistantSites } from "../../shared/bridge/assistant-sites.ts";
import { grantTaskSite } from "./task-sites.ts";
import { BRIDGE_CHANGED, BRIDGE_IDENTITY_KEY, BRIDGE_PORT, type BridgeMessage, type BridgeReply, type BridgeState } from "../../shared/bridge/bridge-messages.ts";
import { visibleBridgeTasks, absentPresence, bridgeIdentity, bridgePresence, defaultBrowserName } from "../../shared/bridge/bridge-state.ts";
import { getStorageItems, setStorageItems } from "../../shared/extension-storage.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import { omemRequest } from "../../shared/omem-client.ts";
import { BRIDGE_PATH, type BridgePending, type BrowserResult, type BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import { PAGE_CONTEXT_PORT } from "../../shared/here/page-context.ts";
import { CDP_MODE_STORAGE_KEY, normalizeCdpMode } from "../../shared/network/cdp-mode.ts";
import { createBridgeJournal } from "./bridge-journal.ts";
import { createBridgeClient, type BridgeConfig, type TaskControl } from "./bridge-client.ts";
import { TAB_SETTINGS_KEY, normalizeTabSettings } from "../../shared/tabs/tab-tidy.ts";

export const BRIDGE_ALARM = "omem.bridge.poll";
/** 页面 ping 让 MV3 worker 保持活动；页面关闭后由 30 秒 alarm 续接。 */
export function createBridgeService(execute: (task: BrowserTask, control: TaskControl) => Promise<BrowserResult>) {
  const journal = createBridgeJournal(chrome.storage.session, chrome.runtime);
  const panels = new Map<chrome.runtime.Port, number>();
  let identity = { id: "", name: "" };
  let state: BridgeState = { enabled: false, connected: false, browser: identity, presence: absentPresence(), tasks: [], pending: [], recent: [] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let configuration = 0;
  const client = createBridgeClient({ journal, presence, execute, changed(connected, error) {
    state.connected = connected; state.error = error; broadcast();
  } });
  const initialized = loadIdentity();

  async function loadIdentity() {
    const saved = await getStorageItems(chrome.storage.local, [BRIDGE_IDENTITY_KEY]);
    const old = bridgeIdentity(saved[BRIDGE_IDENTITY_KEY]);
    identity = old ?? { id: crypto.randomUUID(), name: defaultBrowserName((await chrome.runtime.getPlatformInfo()).os) };
    if (!old) await setStorageItems(chrome.storage.local, { [BRIDGE_IDENTITY_KEY]: identity });
    state.browser = identity;
  }
  /** 每次 judge 都重新查，不拿上一次 poll 的在场状态当依据。 */
  async function presence(tabId?: number) {
    const tab = tabId === undefined ? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0] : await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) return absentPresence();
    const [idle, window] = await Promise.all([chrome.idle.queryState(60), chrome.windows.get(tab.windowId)]);
    return bridgePresence({ idle, focused: window.focused, active: tab.active, sidepanelOpen: [...panels.values()].includes(tab.windowId) });
  }
  function snapshot(): BridgeState {
    return { ...state, tasks: visibleBridgeTasks(journal.entries(), client.config()?.owner), recent: journal.recent() };
  }
  function broadcast() {
    void chrome.runtime.sendMessage({ type: BRIDGE_CHANGED, state: snapshot() }).catch(() => undefined);
  }
  async function refreshPending() {
    const c = client.config();
    if (!c || !client.connected()) { state.pending = []; return; }
    const data = await c.request<{ pending: BridgePending[] }>(BRIDGE_PATH + "/pending?browser=" + encodeURIComponent(identity.id), { timeoutMs: 10_000 });
    if (client.config() === c) { state.pending = data.pending; broadcast(); }
  }
  async function configure() {
    const generation = ++configuration;
    await initialized;
    const [items, sites] = await Promise.all([getStorageItems(chrome.storage.local, [CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY, CDP_MODE_STORAGE_KEY, BRIDGE_IDENTITY_KEY, TAB_SETTINGS_KEY]), loadAssistantSites(chrome.storage.local)]);
    if (generation !== configuration) return;
    identity = bridgeIdentity(items[BRIDGE_IDENTITY_KEY]) ?? identity;
    state.browser = identity;
    const all = normalizeConnections(items[CONNECTIONS_STORAGE_KEY]);
    const selected = items[ACTIVE_CONNECTION_STORAGE_KEY];
    const connection = typeof selected === "string" ? all.find(c => c.id === selected) : all[0];
    const allowTabs = normalizeTabSettings(items[TAB_SETTINGS_KEY]).allowAssistant;
    let config: BridgeConfig | null = null;
    if ((sites.length || allowTabs) && connection) {
      try {
        const endpoint = resolveEndpoint(connection, all);
        if (endpoint.token.startsWith("om_")) config = { identity, sites, allowTabs, endpoint, version: chrome.runtime.getManifest().version,
          owner: JSON.stringify([connection.id, endpoint.base, (connection.kind === "peer" ? all.find(c => c.id === connection.via) : connection)?.user?.id ?? ""]),
          request: (path, options) => omemRequest(endpoint, path, options) };
      } catch { /* 连接已删除时按离线处理，不找另一条连接代发。 */ }
    }
    state.enabled = sites.length > 0 || allowTabs;
    if (!client.configure(config, normalizeCdpMode(items[CDP_MODE_STORAGE_KEY]))) { broadcast(); return; }
    state.pending = [];
    wake();
  }
  function wake() {
    clearTimeout(timer);
    void client.tick().finally(async () => {
      state.presence = await presence().catch(absentPresence);
      await refreshPending().catch(() => undefined);
      broadcast();
      if (client.config()) timer = setTimeout(wake, client.delay());
    });
  }
  let siteListener: ((taskId: string) => Promise<void>) | undefined;
  async function message(input: BridgeMessage): Promise<BridgeReply> {
    await initialized; await journal.ready;
    if (input.type === "omem-bridge:state") { state.presence = await presence(); return { ok: true, state: snapshot() }; }
    if (input.type === "omem-bridge:rename") {
      const name = input.name.trim();
      if (!name || name.length > 160) throw new Error("浏览器名字应为 1–160 个字");
      identity = { ...identity, name }; state.browser = identity;
      await setStorageItems(chrome.storage.local, { [BRIDGE_IDENTITY_KEY]: identity });
      await configure();
    } else if (input.type === "omem-bridge:control") client.control(input.taskId, input.action);
    else if (input.type === "omem-bridge:site") {
      // 只认任务自己提出的那个主机：侧边栏不能借这条消息把任意站点加进名单或放给任务。
      const task = client.active().get(input.taskId);
      if (!task || task.state.phase !== "site" || task.state.site?.host !== input.host || !["once", "always", "deny"].includes(input.choice))
        throw new Error("这个任务现在没有在等这个站点，请刷新");
      if (input.choice === "once") grantTaskSite(input.taskId, input.host);
      else if (input.choice === "always") {
        const added = addAssistantSite(await loadAssistantSites(chrome.storage.local), input.host);
        // 已经在名单里（例如本人刚在管理页加过）不算错，照样继续。
        if (added.sites) { await saveAssistantSites(chrome.storage.local, added.sites); await configure(); }
      }
      if (input.choice !== "deny") await siteListener?.(input.taskId);
      client.answerSite(input.taskId, input.host, input.choice);
    }
    else if (input.type === "omem-bridge:answer") {
      await refreshPending();
      if (!state.pending.some(p => p.askId === input.askId)) throw new Error("这条审批已结束，请刷新列表");
      await client.config()!.request("/api/asks/" + encodeURIComponent(input.askId) + "/answer", { body: { approved: input.approved, ...(input.approved ? { choice: input.choice ?? 0 } : {}) } });
      await refreshPending();
    } else if (input.type === "omem-bridge:context") {
      const [tab] = await chrome.tabs.query({ active: true, windowId: input.windowId });
      if (tab?.id !== undefined && tab.url && client.config() && matchesAnyHost(client.config()!.sites, tab.url))
        return { ok: true, browser: { id: identity.id, tabId: tab.id, url: tab.url, title: tab.title ?? "" } };
    }
    return { ok: true, state: snapshot() };
  }
  /** 所有唤醒监听同步安装；异步初始化只填状态，不负责注册事件。 */
  function install() {
    chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === BRIDGE_ALARM) wake(); });
    void chrome.alarms.create(BRIDGE_ALARM, { periodInMinutes: 0.5 });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && [CONNECTIONS_STORAGE_KEY, ACTIVE_CONNECTION_STORAGE_KEY, ASSISTANT_SITES_STORAGE_KEY, CDP_MODE_STORAGE_KEY, BRIDGE_IDENTITY_KEY, TAB_SETTINGS_KEY].some(k => k in changes)) void configure();
    });
    chrome.runtime.onMessage.addListener((raw, sender, reply) => {
      const commands = ["omem-bridge:state", "omem-bridge:rename", "omem-bridge:control", "omem-bridge:site", "omem-bridge:answer", "omem-bridge:context"];
      if (!commands.includes(raw?.type)) return;
      if (!sender.url?.startsWith(chrome.runtime.getURL(""))) { reply({ ok: false, error: "只有扩展页面可以管理浏览器通道" }); return; }
      void message(raw as BridgeMessage).then(reply, error => reply({ ok: false, error: (error as Error).message }));
      return true;
    });
    chrome.runtime.onConnect.addListener(port => {
      if (![BRIDGE_PORT, PAGE_CONTEXT_PORT].includes(port.name) || !port.sender?.url?.startsWith(chrome.runtime.getURL("sidepanel.html"))) return;
      port.onMessage.addListener(raw => {
        if (["omem-bridge:watch", "omem-here:watch"].includes(raw?.type) && Number.isInteger(raw.windowId)) {
          
          panels.set(port, raw.windowId); void client.reportPresence().catch(() => undefined); wake();
        }
      });
      port.onDisconnect.addListener(() => { panels.delete(port); void presence().then(p => { state.presence = p; broadcast(); void client.reportPresence().catch(() => undefined); wake(); }); });
    });
    chrome.idle.onStateChanged.addListener(() => { void presence().then(p => { state.presence = p; broadcast(); void client.reportPresence().catch(() => undefined); wake(); }); });
    chrome.windows.onFocusChanged.addListener(() => { void presence().then(p => { state.presence = p; broadcast(); void client.reportPresence().catch(() => undefined); wake(); }); });
    chrome.tabs.onActivated.addListener(() => { void presence().then(p => { state.presence = p; broadcast(); void client.reportPresence().catch(() => undefined); wake(); }); });
    void configure();
  }
  /** 本人允许了名单外的站点后，让请求闸给这个任务的标签页重装规则、重开被挡的跳转（闸在通道之后创建，由 background.ts 接上）。 */
  function onSitesChanged(listener: (taskId: string) => Promise<void>) { siteListener = listener; }
  return { install, message, client, journal, presence, refreshPending, snapshot, broadcast, onSitesChanged };
}
