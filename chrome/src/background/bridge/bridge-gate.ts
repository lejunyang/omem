import { redactedBodyPaths } from "../../shared/bridge/bridge-redaction.ts";
import { BRIDGE_PATH, type BridgeJudgment, type BridgePending, type BridgeWatch, type BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import { GATE_SYNC, inactiveGate, type HookGateRequest, parseGateFailure, parseGateCompletion, parseGateObservation, parseGateRequest, parseGateSending, type GateObservation, type HookGateState } from "../../shared/bridge/bridge-hook.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import { loadTaskSites, sitePatternFor } from "./task-sites.ts";
import { loadCdpMode } from "../../shared/network/cdp-mode.ts";
import { redactBody, redactUrl } from "../../shared/recording/recording.ts";
import { actuatorPattern, loginReason } from "../../shared/actuator/actuator.ts";
import { getStorageItems, setStorageItems } from "../../shared/extension-storage.ts";
import { normalizeStoredList } from "../../shared/stored-list.ts";
import type { createBridgeService } from "./bridge-service.ts";
import type { TaskControl } from "./bridge-client.ts";
import { actuatorDelay, type ActuatorGate, type BlockedRequest } from "../actuator/actuator-service.ts";
import { injectPageBridge } from "../page-hook-registration.ts";
import { awaitBridgeJudgment } from "./bridge-judgment.ts";
import { createBridgeNetworkGuard } from "./bridge-network-guard.ts";
import { createBridgeRequests } from "./bridge-requests.ts";
import { actuatorScene } from "../actuator/actuator-page.ts";
import { replayProgress } from "../../shared/bridge/bridge-replay.ts";

export const BRIDGE_LEASES_KEY = "omem.bridge.leases";
export const BRIDGE_TAIL_MS = 2500;
type Lease = { task: BrowserTask; control: TaskControl; sites: string[]; epoch: string; pending: Set<Promise<unknown>>; requests: ReturnType<typeof createBridgeRequests>; error?: string; documents: Set<string>;
  /** 被网络闸挡下的名单外跳转；本人允许那个站点后重新打开它。 */
  blockedNav?: string };
/** 判定时发现目标在名单外：拒绝这一笔，但不停任务（多是页面自己的统计、第三方上报）。 */
class OffListWrite extends Error {}
const MAX_BLOCKED = 50;

/** 唯一判定入口：hook 和表单只报请求材料，任务身份从后台的实际 tab 绑定取得。 */
/** CDP 开着时任务标签页要连调试器、在请求阶段拦下写请求（background.ts 提供；CDP 关着时不调用）。 */
export interface BridgeCdpGate { watch(tabId: number): Promise<void>; unwatch(tabId: number): Promise<void> }
export function createBridgeGate(bridge: ReturnType<typeof createBridgeService>, cdpGate?: BridgeCdpGate): ActuatorGate & { install(): void; sitesChanged(taskId: string): Promise<void>;
  networkAllows(tabId: number, request: { method: string; url: string; postData?: string; headers?: Record<string, string> }, resourceType?: string): Promise<boolean>; networkLost(tabId: number): void } {
  const leases = new Map<number, Lease>();
  const observations = new Map<number, GateObservation[]>();
  const guard = createBridgeNetworkGuard();
  const blockedByTask = new Map<string, BlockedRequest[]>();
  function noteBlocked(taskId: string, entry: Omit<BlockedRequest, "url"> & { url: string }) {
    const list = blockedByTask.get(taskId) ?? [];
    if (list.length < MAX_BLOCKED) list.push({ ...entry, url: redactUrl(entry.url) });
    blockedByTask.set(taskId, list);
  }
  let watch: BridgeWatch = { revision: "", watch: [], siteWriteMethods: ["POST", "PUT", "PATCH", "DELETE"] };
  let writes = Promise.resolve();
  const ready = getStorageItems(chrome.storage.session, [BRIDGE_LEASES_KEY]).then(async items => {
    // 已丢失原请求的 lease 只能撤销。页面内仍在等的 Promise 收到 inactive 就拒绝。
    for (const tabId of normalizeStoredList(items[BRIDGE_LEASES_KEY])) if (Number.isInteger(tabId)) await sync(tabId as number).catch(() => undefined);
  });
  function save() {
    const ids = [...leases.keys()];
    writes = writes.catch(() => undefined).then(() => setStorageItems(chrome.storage.session, { [BRIDGE_LEASES_KEY]: ids }));
    return writes;
  }
  async function sync(tabId: number) { await chrome.tabs.sendMessage(tabId, { type: GATE_SYNC }); }
  async function refreshWatch() {
    const c = bridge.client.config();
    if (!c || !bridge.client.connected()) throw new Error("问不到 omem，请求未发送");
    const next = await c.request<BridgeWatch>(BRIDGE_PATH + "/watch", { timeoutMs: 7000 });
    if (bridge.client.config() !== c) throw new Error("连接已切换，请求未发送");
    if (next.revision !== watch.revision) {
      watch = next;
      for (const tabId of leases.keys()) void sync(tabId).catch(() => undefined);
    }
    return c;
  }
  async function state(tabId: number, sender: chrome.runtime.MessageSender): Promise<HookGateState> {
    const lease = leases.get(tabId);
    // 无租约只凭后台本地事实确认，不等连接、站点设置或 omem 的 /watch；documentId 仍由 sender 绑定。
    if (!lease || lease.control.signal.aborted || lease.task.expiresAt <= Date.now() || lease.control.state.phase === "login") return inactiveGate();
    const sites = await loadTaskSites(lease.task.taskId);
    if (!matchesAnyHost(sites, sender.url ?? "")) return { ...inactiveGate(), active: true, epoch: lease.epoch, expiresAt: lease.task.expiresAt };
    // CDP 开着时网络层（networkAllows）兜住钩子挂不住的写，钩子据此不再拒 beacon、同步 XHR 和提交到别的窗口的表单。
    const cdp = !!cdpGate && await loadCdpMode() === "on";
    return { active: true, sites, watch, expiresAt: lease.task.expiresAt, epoch: lease.epoch, ...(cdp && { cdp }) };
  }
  async function prepare(tabId: number, task: BrowserTask, control: TaskControl) {
    await ready; control.signal.throwIfAborted();
    if (leases.get(tabId)?.task.taskId === task.taskId) return;
    await refreshWatch();
    const sites = await loadTaskSites(task.taskId);
    const lease: Lease = { task, control, sites, epoch: crypto.randomUUID(), pending: new Set(), documents: new Set(),
      requests: createBridgeRequests(control.signal, error => { lease.error = error; }) };
    leases.set(tabId, lease); observations.delete(tabId);
    await save();
    await guard.arm(tabId, sites);
    if (cdpGate && await loadCdpMode() === "on") await cdpGate.watch(tabId);
    control.signal.addEventListener("abort", () => { void suspend(task.taskId); }, { once: true });
    const page = await chrome.tabs.get(tabId);
    if (page.url?.startsWith("http")) { await injectPageBridge(tabId); await sync(tabId); }
  }
  async function suspend(taskId: string) {
    for (const [tabId, lease] of leases) if (lease.task.taskId === taskId) {
      leases.delete(tabId);
      lease.requests.close();
      await sync(tabId).catch(() => undefined);
      await guard.remove(tabId); observations.delete(tabId); approvals.delete(tabId);
      await cdpGate?.unwatch(tabId).catch(() => undefined);
    }
    await save();
  }
  function assert(taskId: string) {
    const failed = [...leases.values()].find(l => l.task.taskId === taskId && l.error);
    if (failed) throw new Error(failed.error);
  }
  async function judge(raw: unknown, sender: chrome.runtime.MessageSender) {
    const input = parseGateRequest(raw);
    const tabId = sender.tab?.id;
    const lease = tabId === undefined ? undefined : leases.get(tabId);
    if (!input || tabId === undefined || !lease || input.epoch !== lease.epoch) throw new Error("没有有效的助手任务，请求未发送");
    await decide(tabId, lease, input, { url: sender.url, frameId: sender.frameId, documentId: sender.documentId });
    // CDP 开着时网络层还会再看到这一笔：记下已批准，网络层见到同一个方法和地址就放过一次，不再问第二遍。
    rememberApproval(tabId, input.method, input.url);
  }
  /** 页面钩子（judge）和 CDP 网络层（networkAllows）共用的判定：名单、在场、omem 的规则和审批。 */
  async function decide(tabId: number, lease: Lease, input: HookGateRequest, sender: { url?: string; frameId?: number; documentId?: string }) {
    const { task, control } = lease;
    await control.checkpoint();
    const sites = await loadTaskSites(task.taskId);
    const page = await chrome.tabs.get(tabId);
    if (!matchesAnyHost(sites, sender.url ?? "") || !matchesAnyHost(sites, page.url ?? "")) throw new Error("页面不在允许的站点名单里，请求未发送");
    // 名单内的页面往名单外写：多半是统计、监控上报。拒掉这一笔（不发出），记进结果的 blocked，任务照常往下走；
    // 真是这一步要靠它完成的写，会在预期或后续步骤上失败，助手看 blocked 就知道原因、可以请本人加名单。
    if (!matchesAnyHost(sites, input.url)) throw new OffListWrite(`${input.method} 请求的目标不在允许的站点名单里，未发送`);
    const c = await refreshWatch();
    const body = redactBody(input.body);
    const progress = task.kind === "replay" ? replayProgress(control.state, await actuatorScene(tabId, sites)) : undefined;
    const work = awaitBridgeJudgment({ browserId: c.identity.id, requestId: input.id, taskId: task.taskId, runId: task.runId,
      method: input.method, url: redactUrl(input.url), redactedBodyPaths: [...new Set([...(input.redactedBodyPaths ?? []), ...redactedBodyPaths(body, input.body)])], ...(body !== undefined && { body: body.slice(0, 65536) }), bodyTruncated: input.bodyTruncated || (body?.length ?? 0) > 65536,
      contentType: input.contentType, page: { url: redactUrl(page.url!), title: page.title?.slice(0, 500) },
      ...(progress ? { progress } : task.kind === "act" ? { progress: { stoppedAt: control.state.steps[control.state.index]!.id, steps: control.state.results } } : {}) }, task.expiresAt, {
      judge: value => c.request<BridgeJudgment>(BRIDGE_PATH + "/judge", { body: value, signal: control.signal, timeoutMs: Math.max(1, Math.min(7000, task.expiresAt - Date.now())) }),
      async pending() { await bridge.refreshPending(); return (await c.request<{ pending: BridgePending[] }>(BRIDGE_PATH + "/pending?browser=" + encodeURIComponent(c.identity.id), { timeoutMs: 7000, signal: control.signal })).pending; },
      presence: async () => (await bridge.presence(tabId)).present,
      async checkpoint() {
        await control.checkpoint();
        if (leases.get(tabId) !== lease || bridge.client.config() !== c) throw new Error("任务或连接已失效，请求未发送");
        if (sender.frameId === 0 && sender.documentId && !lease.documents.has(sender.documentId)) throw new Error("页面已跳转，请求未发送");
      },
      wait: () => actuatorDelay(400, control.signal), now: Date.now,
      async record(result) {
        const url = new URL(redactUrl(input.url));
        await bridge.journal.record({ at: Date.now(), kind: "judgment", taskId: task.taskId, runId: task.runId,
          description: `${input.method} ${url.host}${url.pathname}`, outcome: result.decision, reason: result.reason === "rule" && result.skill ? "skill" : result.reason, rule: result.rule, skill: result.skill }); bridge.broadcast();
      },
      async pendingState() {
        const index = control.state.index;
        const { value: _value, ...step } = control.state.steps[index] ?? {};
        await control.update({ phase: "pending", message: "等本人批准写请求", ...(progress && { scene: {
          stoppedAt: progress.stoppedAt, reason: "pending", text: progress.text, stepNumber: control.state.startStep! + index,
          step: step as typeof control.state.steps[number], actionDone: progress.steps.at(-1)!.actionDone
        } }) });
        await bridge.refreshPending();
      }
    });
    try {
      await work;
      if (control.state.phase === "pending") await control.update({ phase: "running", message: undefined, scene: undefined });
    } catch (error) { lease.error = (error as Error).message; throw error; }
  }
  // 页面钩子批准过的写：CDP 网络层按方法和地址（不含 #）认一次。30 秒内有效，用过就删。
  const approvals = new Map<number, { method: string; url: string; until: number }[]>();
  const bare = (url: string) => { const u = URL.parse(url); if (u) u.hash = ""; return u?.href ?? url; };
  function rememberApproval(tabId: number, method: string, url: string) {
    const now = Date.now();
    approvals.set(tabId, [...(approvals.get(tabId) ?? []).filter(a => a.until > now), { method: method.toUpperCase(), url: bare(url), until: now + 30_000 }].slice(-50));
  }
  function consumeApproval(tabId: number, method: string, url: string) {
    const list = approvals.get(tabId) ?? []; const now = Date.now();
    const index = list.findIndex(a => a.until > now && a.method === method && a.url === bare(url));
    if (index < 0) return false;
    list.splice(index, 1); return true;
  }
  /**
   * CDP 开着时任务标签页的第二道闸（background.ts 的 Fetch.requestPaused，请求阶段、在 Mock 之前调用）：
   * - 不是写、没有任务：放行。页面钩子批准过的同一笔：放行一次。
   * - 钩子挂不住的写（beacon、同步 XHR、Worker 里的请求、提交到别的窗口的表单）在这里判定：名单外的拒掉并记进 blocked，
   *   其余照常问 omem（在场、规则、审批），请求在浏览器里挂着等结果；被拒同样让任务停下，和钩子那条路一致。
   * 返回 false 时调用方用 Fetch.failRequest 拦下。
   */
  async function networkAllows(tabId: number, request: { method: string; url: string; postData?: string; headers?: Record<string, string> }, resourceType?: string) {
    const lease = leases.get(tabId);
    const method = request.method.toUpperCase();
    if (!lease || !/^(POST|PUT|PATCH|DELETE)$/.test(method)) return true;
    if (consumeApproval(tabId, method, request.url)) return true;
    const sites = await loadTaskSites(lease.task.taskId);
    if (!matchesAnyHost(sites, request.url)) { noteBlocked(lease.task.taskId, { method, url: request.url, type: resourceType?.toLowerCase() ?? "request", reason: "off-list" }); return false; }
    const page = await chrome.tabs.get(tabId).catch(() => undefined);
    const contentType = Object.entries(request.headers ?? {}).find(([k]) => k.toLowerCase() === "content-type")?.[1];
    const input: HookGateRequest = { id: crypto.randomUUID(), epoch: lease.epoch, method, url: request.url,
      ...(request.postData !== undefined && { body: request.postData.slice(0, 65536) }), ...((request.postData?.length ?? 0) > 65536 && { bodyTruncated: true }),
      ...(contentType && { contentType: contentType.slice(0, 256) }) };
    const work = decide(tabId, lease, input, { url: page?.url });
    lease.pending.add(work);
    try { await work; return true; }
    catch (error) {
      if (error instanceof OffListWrite) { noteBlocked(lease.task.taskId, { method, url: request.url, type: resourceType?.toLowerCase() ?? "request", reason: "off-list" }); return false; }
      lease.error ??= (error as Error).message; return false;
    } finally { lease.pending.delete(work); }
  }
  async function settle(taskId: string) {
    const held = [...leases.values()].filter(l => l.task.taskId === taskId);
    while (held.some(l => l.pending.size || l.requests.pending().length)) await Promise.all(held.flatMap(l => [...l.pending, ...l.requests.pending()]));
    for (const lease of held) lease.control.signal.throwIfAborted();
    const failed = held.find(lease => lease.error);
    if (failed) throw new Error(failed.error);
    assert(taskId);
  }
  async function finish(taskId: string) {
    const held = [...leases.values()].filter(l => l.task.taskId === taskId);
    if (!held.length) return;
    // 2.5 秒用于接住点击后的新请求；已登记的请求等到 Mock 和发送完成，受原任务期限约束。
    await actuatorDelay(BRIDGE_TAIL_MS, held[0]!.control.signal);
    await settle(taskId);
  }
  function install() {
    chrome.runtime.onMessage.addListener((message, sender, reply) => {
      if (!["omem-bridge:hook-state", "omem-bridge:hook-ready", "omem-bridge:judge", "omem-bridge:request-sending", "omem-bridge:request-complete", "omem-bridge:request-failed", "omem-bridge:observed", "omem-bridge:unsupported"].includes(message?.type) || sender.tab?.id === undefined) return;
      const tabId = sender.tab.id;
      const work = async () => {
        if (message.type === "omem-bridge:hook-state") return { ok: true, state: { ...await state(tabId, sender), documentId: sender.documentId } };
        const lease = leases.get(tabId);
        if (message.type === "omem-bridge:request-failed") {
          const value = parseGateFailure(message.raw);
          if (lease && value?.epoch === lease.epoch && sender.documentId && lease.documents.has(sender.documentId)) lease.error = value.error;
        } else if (message.type === "omem-bridge:unsupported") {
          // beacon 不能挂起等判定，页面钩子已经让它不发出（sendBeacon 返回 false）。它多是统计上报，记一笔、不停任务；
          // 表单（带文件或新窗口）和同步 XHR 通常就是这一步要做的事，仍然停下说明原因。
          const target = typeof message.url === "string" && /^https?:\/\//.test(message.url) ? message.url.slice(0, 2048) : sender.url ?? "";
          if (lease && message.reason === "beacon") noteBlocked(lease.task.taskId, { method: "POST", url: target, type: "beacon", reason: "beacon" });
          else if (lease && ["form", "sync-xhr"].includes(message.reason)) lease.error = "需要开启 CDP 增强：当前请求无法安全挂起，任务已停下";
        } else if (message.type === "omem-bridge:hook-ready") {
          if (lease && lease.epoch === message.epoch && sender.documentId && message.documentId === sender.documentId) {
            // 所有握手文档都能报告内部失败；只有主文档握手可解除标签页的启动保护。
            lease.documents.add(sender.documentId);
            if (sender.frameId === 0) await guard.ready(tabId);
          }
        } else if (message.type === "omem-bridge:judge") {
          const input = parseGateRequest(message.raw);
          if (message.completion === true && lease && input?.epoch === lease.epoch) lease.requests.start(input.id, sender, input);
          await judge(message.raw, sender);
          if (message.completion === true && lease && input?.epoch === lease.epoch) lease.requests.approve(input.id);
        } else if (message.type === "omem-bridge:request-sending") {
          const value = parseGateSending(message.raw);
          if (!lease || value?.epoch !== lease.epoch) throw new Error("原任务已失效，请求未发送");
          await lease.control.checkpoint();
          lease.requests.sending(value.id, sender);
        } else if (message.type === "omem-bridge:request-complete") {
          const value = parseGateCompletion(message.raw);
          if (lease && value?.epoch === lease.epoch) lease.requests.finish(value, sender);
        } else {
          const value = parseGateObservation(message.raw);
          if (lease && value) observations.set(tabId, [...(observations.get(tabId) ?? []), { ...value, at: Date.now() }].slice(-200));
        }
        return { ok: true };
      };
      const result = work();
      const current = leases.get(tabId);
      if (message.type === "omem-bridge:judge") current?.pending.add(result);
      void result.then(reply, error => {
        const lease = leases.get(tabId);
        if (lease && message.type === "omem-bridge:judge" && error instanceof OffListWrite) {
          const input = parseGateRequest(message.raw);
          if (input?.epoch === lease.epoch) { noteBlocked(lease.task.taskId, { method: input.method, url: input.url, type: "request", reason: "off-list" }); lease.requests.drop(input.id); }
          reply({ ok: false, error: (error as Error).message, quiet: true });
          return;
        } else if (lease && message.type === "omem-bridge:judge") {
          lease.error = (error as Error).message;
          const input = parseGateRequest(message.raw);
          if (input?.epoch === lease.epoch) lease.requests.finish({ id: input.id, epoch: input.epoch, ok: false, error: lease.error }, sender);
        }
        reply({ ok: false, error: (error as Error).message });
      }).finally(() => current?.pending.delete(result));
      return true;
    });
    chrome.tabs.onUpdated.addListener((tabId, change) => {
      const lease = leases.get(tabId);
      if (lease && change.status === "loading") {
        lease.requests.documentLeft();
        lease.documents.clear();
        void loadTaskSites(lease.task.taskId).then(sites => guard.arm(tabId, sites));
      }
    });
    chrome.tabs.onRemoved.addListener(tabId => {
      const lease = leases.get(tabId); lease?.requests.documentLeft(true); lease?.requests.close();
      leases.delete(tabId); observations.delete(tabId); void guard.remove(tabId); void save();
    });
    const networkFilter = { urls: ["http://*/*", "https://*/*"] };
    chrome.webRequest.onSendHeaders.addListener(details => { leases.get(details.tabId)?.requests.sent(details); }, networkFilter);
    chrome.webRequest.onHeadersReceived.addListener(details => {
      const lease = leases.get(details.tabId);
      lease?.requests.response(details.requestId, { status: details.statusCode });
      if (lease) observations.set(details.tabId, [...(observations.get(details.tabId) ?? []),
        { method: details.method, url: details.url, status: details.statusCode, at: Date.now() }].slice(-200));
    }, networkFilter);
    chrome.webRequest.onErrorOccurred.addListener(details => {
      const lease = leases.get(details.tabId);
      lease?.requests.response(details.requestId, { error: details.error });
      if (!lease || details.error !== "net::ERR_BLOCKED_BY_CLIENT") return;
      const reason = details.type === "main_frame" && loginReason({ visibleRules: [], url: details.url, sites: lease.sites });
      if (!reason) {
        // 名单内的写被挡只可能是启动保护（钩子还没握手），仍然停下；名单外的写多是第三方上报，记一笔继续。
        if (details.type !== "main_frame") {
          if (matchesAnyHost(lease.sites, details.url)) lease.error = "请求被启动保护阻止（页面还没准备好），任务已停下";
          else noteBlocked(lease.task.taskId, { method: details.method, url: details.url, type: details.type, reason: "off-list" });
          return;
        }
        // 名单外的页面跳转（例如点了一个去别的站点的链接）：不停任务，转成“名单外的站点”提问，等本人在侧边栏回答。
        const host = sitePatternFor(details.url);
        if (!host) { lease.error = "页面要跳到不能打开的地址，任务已停下"; return; }
        lease.blockedNav = details.url;
        void lease.control.update({ phase: "site", tabId: details.tabId, site: { host, url: redactUrl(details.url) }, message: `页面要跳到名单外的站点 ${host}，等本人允许` });
        return;
      }
      // 名单外登录导航先由 DNR 拦下，再解除任务范围让本人处理；不能为了识别登录而放行跳转。
      void lease.control.update({ phase: "login", tabId: details.tabId, message: reason });
      void suspend(lease.task.taskId).then(async () => {
        const tab = await chrome.tabs.update(details.tabId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true });
      }).catch(() => { /* 关页由任务检查点报告。 */ });
    }, { urls: ["http://*/*", "https://*/*"] });
    chrome.webRequest.onCompleted.addListener(details => {
      leases.get(details.tabId)?.requests.response(details.requestId, { status: details.statusCode });
      if (!leases.has(details.tabId)) return;
      observations.set(details.tabId, [...(observations.get(details.tabId) ?? []), { method: details.method, url: details.url, status: details.statusCode, at: Date.now() }].slice(-200));
    }, { urls: ["http://*/*", "https://*/*"] });
  }
  /**
   * 本人允许了名单外的站点（只这一次或加进名单）之后：这个任务的标签页重装网络规则、让页面钩子重读名单，
   * 被挡下的那次跳转重新打开。没有任务的标签页不动。
   */
  async function sitesChanged(taskId: string) {
    for (const [tabId, lease] of leases) if (lease.task.taskId === taskId) {
      lease.sites = await loadTaskSites(taskId);
      await guard.arm(tabId, lease.sites);
      await sync(tabId).catch(() => undefined);
      const url = lease.blockedNav;
      if (url && matchesAnyHost(lease.sites, url)) { lease.blockedNav = undefined; await chrome.tabs.update(tabId, { url }).catch(() => undefined); }
    }
  }
  /** CDP 网络层断了（调试器被断开）：这个标签页上的任务停下。 */
  function networkLost(tabId: number) {
    const lease = leases.get(tabId);
    if (lease) lease.error ??= "调试连接（CDP）断开了，写请求的网络层拦截没了，任务已停下";
  }
  return { install, prepare, suspend, finish, settle, assert, sitesChanged, networkAllows, networkLost,
    blocked(taskId) { const list = blockedByTask.get(taskId) ?? []; blockedByTask.delete(taskId); return list; },
    receipts: taskId => [...leases.values()].filter(l => l.task.taskId === taskId).flatMap(l => l.requests.receipts()).map(r => ({ ...r, url: redactUrl(r.url) })),
    observed(tabId, since, request, patternKind) {
    return !!request && (observations.get(tabId) ?? []).some(r => r.at >= since && r.method === request.method.toUpperCase() &&
      (patternKind === "regex" ? new RegExp(request.urlPattern).test(r.url) : actuatorPattern(request.urlPattern, r.url)) && (request.status === undefined || r.status === request.status));
  } };
}
