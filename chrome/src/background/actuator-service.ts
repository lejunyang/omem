import type { ActuatorStep, BrowserResult, BrowserTask } from "../shared/bridge-protocol.ts";
import type { DomCommand, DomReply } from "../shared/actuator-messages.ts";
import { ActuatorError, actuatorPattern, loginReason } from "../shared/actuator.ts";
import { limitBrowserResult } from "../shared/bridge-results.ts";
import { matchesAnyHost } from "../shared/host-patterns.ts";
import { loadCdpMode } from "../shared/cdp-mode.ts";
import { loadAssistantSites } from "../shared/assistant-sites.ts";
import { getStorageItems, setStorageItems } from "../shared/extension-storage.ts";
import { normalizeStoredList } from "../shared/stored-list.ts";
import { actuatorFetch, actuatorScene, actuatorScreenshot, invokeActuator } from "./actuator-page.ts";
import { limitReplayResult, replayFailure } from "../shared/bridge-replay.ts";
import { createTabOperationQueue } from "./tab-operation-queue.ts";
import type { TaskControl } from "./bridge-client.ts";
import type { NetworkReceipt } from "./bridge-requests.ts";
import { encodeUploadFiles, type UploadFileSource } from "../shared/upload-files.ts";

export const OWNED_TABS_KEY = "omem.bridge.ownedTabs";
export interface ActuatorGate {
  prepare(tabId: number, task: BrowserTask, control: TaskControl): Promise<void>;
  suspend(taskId: string): Promise<void>;
  finish(taskId: string): Promise<void>;
  settle(taskId: string): Promise<void>;
  assert(taskId: string): void;
  receipts(taskId: string): NetworkReceipt[];
  observed(tabId: number, since: number, request: NonNullable<ActuatorStep["expect"]>["request"], patternKind?: "regex"): boolean;
}
export const actuatorDelay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal.reason); };
  const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
});
/** 注入超时也停止后续步骤，迟到的执行器在页面内再次核对同一截止时间。 */
async function bounded<T>(work: Promise<T>, deadline: number, signal: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let stop: () => void;
  const halted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(signal.reason);
    timer = setTimeout(() => reject(new ActuatorError("timeout", "步骤执行超时")), Math.max(0, deadline - Date.now()));
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
  try { return await Promise.race([work, halted]); }
  finally { clearTimeout(timer!); signal.removeEventListener("abort", stop!); }
}
type PageTab = chrome.tabs.Tab & { id: number; url: string };

/** 步骤循环独立于任务 kind；回放接入时复用 runSteps，不再复制定位与审批。 */
export function createActuatorService(gate: ActuatorGate, uploadFileSource?: UploadFileSource) {
  const queue = createTabOperationQueue();
  const background = createTabOperationQueue();
  const owned = new Set<number>();
  const ready = getStorageItems(chrome.storage.session, [OWNED_TABS_KEY]).then(items => {
    for (const id of normalizeStoredList(items[OWNED_TABS_KEY])) if (Number.isInteger(id)) owned.add(id as number);
  });
  async function rememberTabs() { await setStorageItems(chrome.storage.session, { [OWNED_TABS_KEY]: [...owned] }); }
  async function sites() { return loadAssistantSites(chrome.storage.local); }
  async function allow(url: string) {
    if (!matchesAnyHost(await sites(), url) || new URL(url).username || new URL(url).password) throw new ActuatorError("site", "目标不在允许助手使用的站点名单里，请本人先在管理页添加站点");
    if (await loadCdpMode() === "on") throw new ActuatorError("cdp", "CDP 开着时助手的写请求判定未实现，任务拒绝执行");
  }
  async function tab(id: number, control: TaskControl): Promise<PageTab> {
    await control.checkpoint();
    const found = await chrome.tabs.get(id);
    if (!found.url || found.incognito) throw new ActuatorError("site", "无法操作这个标签页");
    const reason = loginReason({ visibleRules: [], url: found.url, sites: await sites() });
    if (reason) { await handoff(found, reason, control); return tab(id, control); }
    await allow(found.url);
    return found as PageTab;
  }
  async function handoff(page: chrome.tabs.Tab, reason: string, control: TaskControl) {
    await gate.suspend(control.state.taskId);
    await control.update({ phase: "login", tabId: page.id, message: reason });
    await chrome.tabs.update(page.id!, { active: true }); await chrome.windows.update(page.windowId, { focused: true });
    if (control.state.kind === "replay") throw new ActuatorError("login", reason);
    await control.checkpoint();
  }
  async function invoke(id: number, command: DomCommand, task: BrowserTask, control: TaskControl, deadline = task.expiresAt): Promise<DomReply> {
    const page = await tab(id, control);
    await gate.prepare(id, task, control);
    const reply = await bounded(invokeActuator(page, command, await sites(), deadline), deadline, control.signal);
    if (task.kind === "replay" && reply.ok && command.kind === "step" && command.step.action === control.state.steps[control.state.index]!.action)
      await control.update({ actionDone: true });
    await control.checkpoint();
    if (reply.login) { await handoff(page, reply.login.reason, control); return invoke(id, command, task, control, deadline); }
    return reply;
  }
  function requireSuccess(reply: DomReply) {
    if (!reply.ok) throw new ActuatorError(reply.reason ?? "page", reply.error ?? "页面操作失败", reply.candidates);
  }
  async function waitLoaded(id: number, task: BrowserTask, control: TaskControl, deadline: number) {
    while (Date.now() < deadline) {
      await control.checkpoint();
      const pending = await chrome.tabs.get(id);
      // tabs.update 返回时 url 仍可能是 about:blank；只检查待导航地址，不把空页交给执行器。
      if (pending.pendingUrl) {
        // 名单外登录跳转由网络闸阻止并转交本人；在错误事件到达前保留闸，不抢先结束任务。
        if (loginReason({ visibleRules: [], url: pending.pendingUrl, sites: await sites() })) { await actuatorDelay(100, control.signal); continue; }
        await allow(pending.pendingUrl);
      }
      if (pending.url !== "about:blank" && !pending.pendingUrl) {
        const page = await tab(id, control);
        if (page.status === "complete") return;
      }
      await actuatorDelay(100, control.signal);
    }
    throw new ActuatorError("timeout", "页面加载超时");
  }
  async function open(url: string, active: boolean, task: BrowserTask, control: TaskControl) {
    await allow(url);
    // 先开空页并绑定任务，再导航。页面的首个写请求也必须在判定范围内。
    const page = await chrome.tabs.create({ url: "about:blank", active });
    const id = page.id!; owned.add(id); await rememberTabs();
    await gate.prepare(id, task, control);
    await chrome.tabs.update(id, { url });
    return id;
  }
  async function expectStep(id: number, step: ActuatorStep, task: BrowserTask, control: TaskControl, since: number, deadline: number) {
    if (!step.expect) return;
    while (true) {
      // 审批可能晚于单步超时；沿用请求闸等待，批准后再给预期完整的等待时间。
      // 先处理 pending 再检查截止时间，任务总期限仍由 expiresAt 和取消信号约束。
      if (control.state.phase === "pending") {
        await gate.settle(task.taskId);
        deadline = Math.min(task.expiresAt, Date.now() + (step.timeoutMs ?? 15_000));
      }
      if (Date.now() >= deadline) break;
      const page = await tab(id, control);
      const urlOk = !step.expect.urlPattern || (task.kind === "replay" ? new RegExp(step.expect.urlPattern).test(page.url) : actuatorPattern(step.expect.urlPattern, page.url));
      let appears: DomReply | undefined;
      try {
        appears = step.expect.appears ? await invoke(id, { kind: "step", step: { ...step, action: "wait_for", locator: step.expect.appears } }, task, control, deadline) : undefined;
        // 页面自己报告截止时间也属于同一预期阶段，和后台计时器的分类一致。
        if (appears && !appears.ok && appears.reason !== "missing") requireSuccess(appears);
      } catch (error) {
        // 动作已经完成，预期探测刚好跨过截止时间也属于“预期未满足”。动作执行超时仍在上游报告。
        if (task.kind === "replay" && error instanceof ActuatorError && error.reason === "timeout")
          throw new ActuatorError("expectation", "步骤预期未满足，已停下并保留现场");
        throw error;
      }
      const requestOk = !step.expect.request || gate.observed(id, since, step.expect.request, task.kind === "replay" ? "regex" : undefined);
      gate.assert(task.taskId);
      if (urlOk && (!appears || appears.ok) && requestOk) return;
      await actuatorDelay(100, control.signal);
    }
    throw new ActuatorError(task.kind === "replay" ? "expectation" : "timeout", "步骤预期未满足，已停下并保留现场");
  }
  async function runSteps(task: BrowserTask, initial: number, control: TaskControl): Promise<BrowserResult> {
    let current = initial;
    const steps = task.args.steps as ActuatorStep[];
    for (let index = 0; index < steps.length; index++) {
      const step = steps[index]!;
      await control.checkpoint(); await gate.settle(task.taskId); gate.assert(task.taskId);
      await control.update({ index, tabId: current, ...(task.kind === "replay" && { actionDone: false }) });
      const deadline = Math.min(task.expiresAt, Date.now() + (step.timeoutMs ?? 15_000));
      const since = Date.now();
      let data: unknown;
      let chooser: Pick<DomReply, "fileChooser" | "message"> = {};
      if (typeof step.tab === "object") current = step.tab.tabId;
      if (step.action === "open_tab" || step.tab === "new_active" || step.tab === "new_background") {
        const url = step.action === "open_tab" ? step.value : task.args.origin;
        current = await open(new URL(String(url), String(task.args.origin)).href, step.tab !== "new_background", task, control);
        await control.update({ tabId: current, ...(task.kind === "replay" && step.action === "open_tab" && { actionDone: true }) });
        await waitLoaded(current, task, control, deadline);
      }
      // tab 只决定动作落在哪一页；新页加载后，仍须执行填写、点击或提取。
      await control.update({ tabId: current });
      if (step.action === "navigate") {
        const page = await tab(current, control); const url = new URL(step.value ?? "", page.url).href;
        await allow(url); await gate.prepare(current, task, control); await chrome.tabs.update(current, { url });
        if (task.kind === "replay") await control.update({ actionDone: true });
        await waitLoaded(current, task, control, deadline);
      } else if (step.action === "close_tab") {
        await tab(current, control);
        if (!owned.has(current)) throw new ActuatorError("ownership", "只能关闭助手自己打开的标签页");
        await chrome.tabs.remove(current); owned.delete(current); await rememberTabs(); current = initial;
      } else if (step.action !== "open_tab") {
        if (step.action === "upload" && !uploadFileSource) throw new ActuatorError("unsupported", "上传还没接通");
        const uploadFiles = step.action === "upload" ? encodeUploadFiles(await bounded(uploadFileSource!(task, step), deadline, control.signal)) : undefined;
        let reply: DomReply;
        do {
          reply = await invoke(current, { kind: "step", step, taskId: task.taskId, ...(uploadFiles && { uploadFiles }) }, task, control, deadline);
          if (reply.ok || !["missing", "disabled"].includes(reply.reason ?? "")) break;
          // SPA 渲染和控件启用共用单步期限。重找仍走 invoke，逐次核对名单、暂停和登录。
          const remaining = deadline - Date.now();
          if (remaining <= 200) {
            await actuatorDelay(Math.max(0, remaining), control.signal);
            const seconds = Math.round((deadline - since) / 100) / 10;
            const frames = reply.outsideFrames?.length ? `；页面含名单外的框架：${reply.outsideFrames.join("、")}` : "";
            throw new ActuatorError("timeout", (reply.reason === "disabled" ? `等了 ${seconds} 秒，元素一直不可操作` : `等了 ${seconds} 秒，元素还没出现`) + frames, reply.candidates);
          }
          await actuatorDelay(200, control.signal);
        } while (true);
        requireSuccess(reply);
        data = reply.data;
        chooser = { ...(reply.fileChooser && { fileChooser: reply.fileChooser }), ...(reply.message && { message: reply.message }) };
      }
      await control.update({ tabId: current, ...(task.kind === "replay" && { actionDone: true }) });
      await expectStep(current, step, task, control, since, deadline);
      const results = [...control.state.results, { id: step.id, ok: true, ...chooser, ...(task.kind === "replay" && { actionDone: true }), ...(data !== undefined && { data }) }];
      // click 后可能同步导航；下一步前检查新主机和登录框。
      if (step.action !== "close_tab") requireSuccess(await invoke(current, { kind: "inspect" }, task, control));
      // 这一步引起的请求判定、发送和响应也核对完才记成功；否则最后一步被拒会误报成功。
      if (index === steps.length - 1) await gate.finish(task.taskId);
      else await gate.settle(task.taskId);
      gate.assert(task.taskId);
      await control.update({ results });
    }
    return { ok: true, result: { steps: control.state.results } };
  }
  async function runOnTab(task: BrowserTask, id: number, control: TaskControl, collect: (requests: NetworkReceipt[]) => void): Promise<BrowserResult> {
    const targets = ["act", "replay"].includes(task.kind) ? (task.args.steps as ActuatorStep[]).flatMap(s => typeof s.tab === "object" ? [s.tab.tabId] : []) : [];
    // 显式跨标签页步骤同时持有这些页的锁，按编号取锁避免两项交叉切页时互相等待。
    const ids = [...new Set([id, ...targets])].sort((a, b) => a - b);
    const locked = (index: number): Promise<BrowserResult> => index < ids.length ? queue(ids[index]!, () => locked(index + 1)) : work();
    async function work() {
      try {
        const value = await runTaskOnTab(task, id, control);
        if (task.kind !== "act" && task.kind !== "replay") await gate.finish(task.taskId);
        return value;
      } finally { collect(gate.receipts(task.taskId)); await gate.suspend(task.taskId); }
    }
    return locked(0);
  }
  async function runTaskOnTab(task: BrowserTask, id: number, control: TaskControl): Promise<BrowserResult> {
    const page = await tab(id, control);
    if (new URL(page.url).origin !== task.args.origin) throw new ActuatorError("origin", "标签页已不在任务指定的站点，请重新读取标签页");
    await control.update({ tabId: id });
    requireSuccess(await invoke(id, { kind: "inspect" }, task, control));
    if (task.kind === "act" || task.kind === "replay") return runSteps(task, id, control);
    if (task.kind === "read") {
      const reply = await invoke(id, { kind: "read", start: Number(task.args.start ?? 0), limit: Math.min(200_000, Number(task.args.limit ?? 20_000)), selectors: task.args.selectors as Record<string, string> | undefined }, task, control);
      requireSuccess(reply);
      const { ok: _ok, ...result } = reply;
      if (task.args.screenshot) return { ok: true, result: { ...result, ...await actuatorScreenshot(await tab(id, control), await sites()) } };
      return { ok: true, result };
    }
    const url = new URL(String(task.args.path), String(task.args.origin));
    if (url.origin !== task.args.origin) throw new ActuatorError("origin", "browser_fetch 只允许同源请求");
    for (const [k, v] of Object.entries(task.args.query as Record<string, string> ?? {})) url.searchParams.set(k, v);
    await allow(url.href);
    const headers = Object.fromEntries(Object.entries(task.args.headers as Record<string, string> ?? {}).filter(([k]) => ["accept", "content-type", "if-match", "if-none-match"].includes(k)));
    const response = await actuatorFetch(id, { id: task.taskId, url: url.href, method: String(task.args.method ?? "GET"), headers, body: task.args.body as string | undefined, expiresAt: task.expiresAt }, control.signal);
    return { ok: true, result: { status: response.status, text: response.text, contentType: response.contentType }, ...(response.truncated && { truncated: ["text"] }) };
  }
  async function execute(task: BrowserTask, control: TaskControl): Promise<BrowserResult> {
    await ready;
    let result: BrowserResult;
    const requests: NetworkReceipt[] = [];
    const collect = (entries: NetworkReceipt[]) => { requests.push(...entries); };
    let temporary: number | undefined;
    try {
      if (await loadCdpMode() === "on") throw new ActuatorError("cdp", "CDP 开着时助手的写请求判定未实现，任务拒绝执行");
      if (task.kind === "tabs") {
        const allowed = await sites();
        return limitBrowserResult({ ok: true, result: { tabs: (await chrome.tabs.query({})).filter(t => t.id !== undefined && !t.incognito && matchesAnyHost(allowed, t.url ?? "")).map(t => ({ tabId: t.id, url: t.url, title: (t.title ?? "").slice(0, 500), active: t.active })) } });
      }
      await allow(String(task.args.origin));
      if (task.tabId !== undefined) result = await runOnTab(task, task.tabId, control, collect);
      else result = await background(-1, async () => {
        const existing = (await chrome.tabs.query({})).find(t => t.id !== undefined && !t.incognito && t.url && new URL(t.url).origin === task.args.origin);
        const id = existing?.id ?? await open(String(task.args.origin), false, task, control);
        if (!existing) temporary = id;
        await waitLoaded(id, task, control, Math.min(task.expiresAt, Date.now() + 15_000));
        return runOnTab(task, id, control, collect);
      });
    } catch (error) {
      const e = error as Error;
      let scene: Record<string, unknown> = {};
      if (task.kind !== "replay" && !control.signal.aborted && control.state.tabId !== undefined) {
        const page = await chrome.tabs.get(control.state.tabId).catch(() => undefined);
        if (page?.id !== undefined && page.url && matchesAnyHost(await sites(), page.url)) {
          const read = await invokeActuator(page as PageTab, { kind: "read", start: 0, limit: 4000 }, await sites()).catch(() => undefined);
          scene = { url: page.url, ...(read?.text && { text: read.text }) };
        }
      }
      result = task.kind === "replay" ? replayFailure(control.state, e,
        control.state.tabId === undefined ? "" : await actuatorScene(control.state.tabId, await sites()), control.signal.aborted ? "page_error" : undefined)
        : { ok: false, error: e.message, result: { ...scene, steps: control.state.results, stoppedAt: control.state.steps[control.state.index]?.id,
        reason: error instanceof ActuatorError ? error.reason : control.signal.aborted ? "cancelled" : "page", ...(error instanceof ActuatorError && { candidates: error.candidates }) } };
    } finally {
      await gate.suspend(task.taskId);
      if (temporary !== undefined) { await chrome.tabs.remove(temporary).catch(() => undefined); owned.delete(temporary); await rememberTabs(); }
      if (control.state.tabId !== undefined) {
        const page = await chrome.tabs.get(control.state.tabId).catch(() => undefined);
        if (page?.id !== undefined && page.url && matchesAnyHost(await sites(), page.url)) await invokeActuator(page as PageTab, { kind: "clear" }, await sites()).catch(() => undefined);
      }
    }
    // 宿主回放协议不接收 requests；不要让无用的大请求清单挤掉必须保留的步骤账本。
    if (task.kind === "replay") return limitReplayResult(result);
    return limitBrowserResult(requests.length ? { ...result, result: { ...result.result, requests } } : result);
  }
  return { execute, runSteps };
}
