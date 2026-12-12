import type { ActuatorStep, BridgeHttp, BrowserCancel, BrowserResult, BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import { BRIDGE_PATH } from "../../shared/bridge/bridge-protocol.ts";
import type { BridgeIdentity, BridgeJournalEntry, BridgePresence, BridgeTaskState } from "../../shared/bridge/bridge-messages.ts";
import { registrationSites } from "../../shared/bridge/bridge-state.ts";
import { OmemError } from "../../shared/omem-client.ts";
import { createTabOperationQueue } from "../tab-operation-queue.ts";
import type { createBridgeJournal } from "./bridge-journal.ts";
import { replayFailure, replayTaskFields } from "../../shared/bridge/bridge-replay.ts";
import { ActuatorError } from "../../shared/actuator/actuator.ts";
import { actuatorScene } from "../actuator/actuator-page.ts";
import type { CdpMode } from "../../shared/network/cdp-mode.ts";
import { TABS_CAPABILITY } from "../../shared/tabs/tab-tidy.ts";
import { UI_PROBE_CAPABILITY } from "../../shared/pick/ui-probe.ts";

export interface TaskControl {
  signal: AbortSignal;
  state: BridgeTaskState;
  update(patch: Partial<BridgeTaskState>): Promise<void>;
  checkpoint(): Promise<void>;
}
export interface BridgeConfig {
  identity: BridgeIdentity; owner: string; sites: string[]; version: string; request: BridgeHttp;
  /** 全部标签页清单独立授权；没有页面站点名单时也可登记这一项能力。 */
  allowTabs?: boolean;
  endpoint: { base: string; token: string };
}
export interface BridgeClientDeps {
  journal: ReturnType<typeof createBridgeJournal>;
  presence(tabId?: number): Promise<BridgePresence>;
  execute(task: BrowserTask, control: TaskControl): Promise<BrowserResult>;
  changed(connected: boolean, error?: string): void;
}

/** 只有站点名单变多、其余通道属性都没变：这种变化不该停掉在跑的任务。 */
function grewOnly(a: BridgeConfig, b: BridgeConfig): boolean {
  return a.owner === b.owner && a.endpoint.base === b.endpoint.base && a.endpoint.token === b.endpoint.token &&
    a.identity.id === b.identity.id && a.identity.name === b.identity.name && a.version === b.version &&
    Boolean(a.allowTabs) === Boolean(b.allowTabs) && b.sites.length > a.sites.length && a.sites.every(s => b.sites.includes(s));
}

/** 一个通道只有一个 poll；取消先处理，任务独立运行，审批期间仍能接收取消。 */
export function createBridgeClient(deps: BridgeClientDeps) {
  let config: BridgeConfig | null = null;
  let cdpMode: CdpMode = "off";
  let connected = false;
  let epoch = 0;
  let polling: Promise<void> | undefined;
  let pollAbort: AbortController | undefined;
  let failures = 0;
  let nextAttempt = 0;
  const queue = createTabOperationQueue();
  const active = new Map<string, { abort: AbortController; waiters: Set<() => void>; state: BridgeTaskState }>();
  function publish(error?: string) { deps.changed(connected, error); }

  function configure(next: BridgeConfig | null, mode: CdpMode = "off") {
    next = next && (next.sites.length || next.allowTabs) ? { ...next, sites: [...new Set(next.sites)].sort() } : null;
    // storage 会因别的连接、显示名或默认空间变化而通知；只比较实际通道，不能用新建的 request 闭包判变化。
    // 名单只增不减（本人在「名单外的站点」提问上点了“加进名单”，或在管理页加了一条）：重新登记，但不打断在跑的任务。
    // 原地换 sites、不换代次，任务手里的 config 和正在等的判定都还有效；名单缩小、换连接、换身份仍按下面的整体重置。
    if (cdpMode === mode && config && next && grewOnly(config, next)) {
      config.sites = next.sites;
      connected = false; nextAttempt = 0; failures = 0;
      pollAbort?.abort();
      publish();
      return true;
    }
    if (cdpMode === mode && (config === next || (config && next && config.owner === next.owner &&
      config.endpoint.base === next.endpoint.base && config.endpoint.token === next.endpoint.token &&
      config.identity.id === next.identity.id && config.identity.name === next.identity.name &&
      config.version === next.version &&
      Boolean(config.allowTabs) === Boolean(next.allowTabs) &&
      JSON.stringify(config.sites) === JSON.stringify(next.sites)))) return false;
    epoch++;
    config = next;
    // CDP 开或关会换掉写请求的拦截方式（CDP 开着时多一道网络层的闸），进行中的任务按旧方式拿到的许可不能沿用，停下重派。
    const toggled = cdpMode !== mode;
    cdpMode = mode;
    connected = false; nextAttempt = 0; failures = 0;
    pollAbort?.abort();
    const reason = toggled ? new ActuatorError("cdp", "CDP 开关变了，进行中的任务已停下：写请求的拦截方式跟着变，请重新派")
      : new Error("连接或站点名单已改变，任务已停止");
    for (const task of active.values()) task.abort.abort(reason);
    publish();
    return true;
  }
  /** 本人回答名单外站点的提问：放行（once / always，站点已由调用方加好）就继续，拒绝就让任务失败。 */
  function answerSite(taskId: string, host: string, choice: "once" | "always" | "deny") {
    const task = active.get(taskId);
    if (!task) throw new Error("任务已经结束");
    if (task.state.phase !== "site" || task.state.site?.host !== host) throw new Error("这个任务现在没有在等这个站点");
    if (choice === "deny") task.abort.abort(new ActuatorError("site", `本人没有允许 ${host}`));
    else { task.state.phase = "running"; task.state.site = undefined; task.state.message = undefined; for (const resume of task.waiters) resume(); }
    void deps.journal.save().then(() => publish());
  }
  function control(taskId: string, action: "pause" | "resume" | "stop") {
    const task = active.get(taskId);
    if (!task) throw new Error("任务已经结束");
    if (action === "stop") task.abort.abort(new Error("本人已停下任务"));
    else if (action === "pause") task.state.phase = "paused";
    else { task.state.phase = "running"; for (const resume of task.waiters) resume(); }
    void deps.journal.save().then(() => publish());
  }
  async function deliver(c: BridgeConfig, entry: BridgeJournalEntry) {
    if (entry.recoverScene) {
      const text = entry.state.tabId === undefined ? "" : await actuatorScene(entry.state.tabId, c.sites);
      entry.result!.result!.text = text;
      entry.state.scene!.text = text;
      entry.recoverScene = false;
      await deps.journal.save();
    }
    try {
      await c.request(BRIDGE_PATH + "/result", { body: { taskId: entry.taskId, ...entry.result }, timeoutMs: 10_000 });
    } catch (error) {
      if (!(error instanceof OmemError && error.status === 409)) throw error;
    }
    entry.delivery = "sent";
    await deps.journal.save();
  }
  async function accept(c: BridgeConfig, packet: BrowserTask, generation: number) {
    const acknowledge = () => c.request(BRIDGE_PATH + "/ack", { body: { browser: c.identity.id, taskId: packet.taskId }, timeoutMs: 7000 });
    const previous = deps.journal.entries().find(e => e.taskId === packet.taskId && e.owner === c.owner);
    if (previous) {
      // 同 id 正在跑只确认领取；已经做完直接重交持久化结果，绝不再点一次。
      if (previous.result) await deliver(c, previous);
      else await acknowledge();
      return;
    }
    const state: BridgeTaskState = { taskId: packet.taskId, runId: packet.runId, kind: packet.kind, tabId: packet.tabId,
      title: packet.title, runTitle: packet.runTitle, initiator: packet.initiator, phase: "queued", steps: packet.kind === "act" ? packet.args.steps as ActuatorStep[] : [], index: 0, results: [],
      ...(packet.kind === "replay" && replayTaskFields(packet)) };
    const entry: BridgeJournalEntry = { taskId: packet.taskId, owner: c.owner, expiresAt: packet.expiresAt, state, delivery: "running" };
    await deps.journal.add(entry);
    const abort = new AbortController();
    const running = { abort, state, waiters: new Set<() => void>() };
    active.set(packet.taskId, running);
    const timer = setTimeout(() => abort.abort(new Error("浏览器任务超时")), Math.max(0, packet.expiresAt - Date.now()));
    const update = async (patch: Partial<BridgeTaskState>) => { Object.assign(state, patch); await deps.journal.save(); publish(); };
    const checkpoint = async () => {
      abort.signal.throwIfAborted();
      if (generation !== epoch) throw new Error("连接已切换");
      if (state.kind === "replay" && state.phase === "login") throw new ActuatorError("login", state.message ?? "页面要求登录，回放已停下");
      if (state.phase === "paused" || state.phase === "login" || state.phase === "site") await new Promise<void>((resolve, reject) => {
        // 页面可能并发发出多个待批请求；继续必须唤醒每个等待点，不能覆盖单个回调。
        const resume = () => { abort.signal.removeEventListener("abort", stop); running.waiters.delete(resume); resolve(); };
        const stop = () => { running.waiters.delete(resume); reject(abort.signal.reason); };
        running.waiters.add(resume);
        abort.signal.addEventListener("abort", stop, { once: true });
        if (abort.signal.aborted) stop();
      });
      abort.signal.throwIfAborted();
    };
    // 宿主已串行跨页任务；本地仍给未指定页面的任务一条队列，实际页面的锁由执行器持有。
    const execute = async () => {
      try {
        await checkpoint();
        await update({ phase: "running" });
        entry.result = await deps.execute(packet, { signal: abort.signal, state, update, checkpoint });
      } catch (error) {
        entry.result = packet.kind === "replay" ? replayFailure(state, error as Error)
          : { ok: false, error: (error as Error).message, result: { steps: state.results, stoppedAt: state.steps[state.index]?.id } };
      } finally {
        clearTimeout(timer); active.delete(packet.taskId);
      }
      state.phase = entry.result.ok ? "done" : "failed";
      state.message = entry.result.error;
      state.finishedAt = Date.now();
      state.candidates = (entry.result.result?.candidates ?? state.scene?.candidates) as BridgeTaskState["candidates"];
      entry.delivery = "outbox";
      await deps.journal.record({ at: Date.now(), kind: "task", taskId: packet.taskId, runId: packet.runId,
        description: packet.kind, outcome: entry.result.ok ? "完成" : entry.result.error ?? "失败",
        ...(packet.kind === "replay" && { taskKind: "replay", skill: state.skill, scene: state.scene }) });
      publish();
      // 切换连接后保留原归属，不能把旧结果发给新服务器。
      if (config?.owner === c.owner) await deliver(c, entry);
    };
    // 清单和待处理方案没有页面动作；允许后来的提案替换正在等待本人的旧提案。
    const scheduled = packet.kind === "tabs-overview" || packet.kind === "tabs-propose" ? execute() : queue(packet.tabId ?? -1, execute);
    void scheduled.catch(() => { /* 交结果失败保留 outbox，下次轮询先补交。 */ });
    await acknowledge();
  }
  async function pollOnce() {
    await deps.journal.ready;
    const c = config;
    const generation = epoch;
    if (!c || Date.now() < nextAttempt) return;
    pollAbort = new AbortController();
    try {
      if (!connected) {
        await c.request(BRIDGE_PATH + "/hello", { body: { browserId: c.identity.id, name: c.identity.name,
          version: c.version, sites: registrationSites(c.sites), capabilities: [TABS_CAPABILITY, UI_PROBE_CAPABILITY, ...["read", "act", "fetch", "replay", "login-state"].map(k => "bridge-v1:" + k)] }, signal: pollAbort.signal, timeoutMs: 10_000 });
        if (epoch !== generation) return;
        connected = true; publish();
      }
      for (const entry of deps.journal.entries().filter(e => e.owner === c.owner && e.delivery === "outbox")) await deliver(c, entry);
      const presence = await deps.presence();
      const reply = await c.request<{ tasks: (BrowserTask | BrowserCancel)[] }>(BRIDGE_PATH + "/poll?" + new URLSearchParams({ browser: c.identity.id, presence: presence.present ? "1" : "0" }), { signal: pollAbort.signal, timeoutMs: 28_000 });
      if (epoch !== generation) return;
      const cancelled = new Set(reply.tasks.filter(p => p.kind === "cancel").map(p => p.taskId));
      for (const id of cancelled) active.get(id)?.abort.abort(new Error("运行或任务已结束"));
      for (const packet of reply.tasks) if (packet.kind !== "cancel" && !cancelled.has(packet.taskId)) await accept(c, packet, generation);
      failures = 0; nextAttempt = 0;
    } catch (error) {
      if (epoch !== generation || pollAbort?.signal.aborted) return;
      connected = false;
      nextAttempt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5));
      publish((error as Error).message);
    }
  }
  function tick(): Promise<void> {
    if (polling) return polling;
    polling = pollOnce().finally(() => { polling = undefined; });
    return polling;
  }
  async function reportPresence() {
    const c = config;
    if (!c || !connected) return;
    const value = await deps.presence();
    if (config !== c) return;
    await c.request(BRIDGE_PATH + "/presence", { body: { browser: c.identity.id, presence: value.present }, timeoutMs: 7000 });
  }
  return { configure, control, answerSite, tick, reportPresence, config: () => config, connected: () => connected,
    delay: () => Math.max(100, nextAttempt - Date.now()), active: () => active };
}
