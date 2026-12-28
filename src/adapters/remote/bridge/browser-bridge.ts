import { randomUUID } from "node:crypto";
import { z } from "zod";
import { stopRequested } from "../../../kernel/agent/run/runs.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import type { App, AppEvent } from "../../../core/app.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { isToolOwner } from "../../../kernel/identity/tools.ts";
import { one, dbTurnAtFirstQuery, dbEvent } from "../../../core/db.ts";
import { HttpError } from "../../../core/util.ts";
import { TABS_CAPABILITY } from "../browser/browser-tabs-contract.ts";
import { normalizeReplayResult } from "../browser/browser-replay.ts";

export const writeMethods = ["POST", "PUT", "PATCH", "DELETE"] as const;
export const webUrl = z.httpUrl().max(8192);
export const browserId = z.string().min(1).max(128);
export const helloSchema = z.object({
  browserId, name: z.string().min(1).max(160), version: z.string().min(1).max(80),
  sites: z.array(z.string().max(255).regex(/^(?:\*\.)?[\w.-]+$/)).max(256),
  capabilities: z.array(z.string().min(1).max(64)).max(64),
});
export type BrowserInfo = z.infer<typeof helloSchema>;
export type TaskKind = "tabs" | "read" | "act" | "fetch" | "replay" | "login-state" | "tabs-overview" | "tabs-propose";
export interface BrowserTask {
  taskId: string; runId: string; kind: TaskKind; tabId?: number; args: Record<string, unknown>; expiresAt: number; skill?: string;
  /** 界面上任务卡的标题；登录态这类任务靠它显示“切到哪份档案”。 */
  title?: string;
  runTitle?: string; initiator?: { name?: string; channel?: string; conversationId?: string; conversationTitle?: string };
}
export type Cancel = { kind: "cancel"; runId: string; taskId: string };
type Packet = BrowserTask | Cancel;
export interface BrowserResult {
  ok: boolean; result?: Record<string, unknown>; error?: string; truncated?: string[]; askId?: string; taskId?: string;
}
type Browser = { info: BrowserInfo; seen: number; presentAt: number | null; cancels: Cancel[]; wake?: (deliver?: boolean) => void };
export type SharedRead = { holder: string; check: () => unknown };
type Job = { permitted: () => Promise<boolean>; task: BrowserTask; browser: Browser; ctx: ToolContext; claimed: boolean; acknowledged: boolean; resolve: (r: BrowserResult) => void; timer: NodeJS.Timeout; cleanup: Map<string, () => unknown> };
export const offlineMessage = "本人的浏览器没连上，请本人打开 Chrome 并在扩展里允许这个站点";
const online = (b: Browser) => Date.now() - b.seen <= 90_000;
const present = (b: Browser) => b.presentAt !== null && Date.now() - b.presentAt <= 30_000;

function prefix(text: string, limit: number) {
  const buf = Buffer.from(text);
  if (buf.length <= limit) return text;
  let end = limit;
  while ((buf[end]! & 0xc0) === 0x80) end--;
  return buf.toString("utf8", 0, end);
}

/** A page snapshot's JSON (loops/uidesign/probe/browser.ts), at most: 5000 nodes take about 2 MB. */
const PROBE_CHARS = 3 * 1024 * 1024;

// Text and structured fields have separate budgets. A partial encoded image is unusable.
function limited(input: BrowserResult, dataLimit = 200_000): BrowserResult {
  const { text, screenshot, probe, ...fields } = input.result ?? {};
  const truncated = [...(input.truncated ?? [])];
  const json = JSON.stringify(fields);
  const data = prefix(json, dataLimit);
  const result: Record<string, unknown> = data === json ? fields : { jsonPrefix: data };
  if (data !== json) truncated.push("data");
  if (typeof text === "string") {
    result.text = prefix(text, 200_000);
    if (result.text !== text) truncated.push("text");
  }
  if (typeof screenshot === "string") {
    if (screenshot.length <= 4 * 1024 * 1024 && /^[\w+/]*={0,2}$/.test(screenshot)) result.screenshot = screenshot;
    else truncated.push("screenshot");
  }
  // A snapshot cut short does not parse: it comes whole or not at all.
  if (typeof probe === "string") {
    if (probe.length <= PROBE_CHARS) result.probe = probe;
    else truncated.push("probe");
  }
  const error = input.error && prefix(input.error, 200_000);
  if (error !== input.error) truncated.push("error");
  return { ok: input.ok, ...(input.result && { result }), ...(error && { error }), ...(truncated.length && { truncated }) };
}

async function permitted(ctx: ToolContext, holder: string, kind: TaskKind, args: Record<string, unknown>, shared?: SharedRead) {
  const { app, userId, runId } = ctx;
  if (!runId || await runUser(app, runId) !== userId) return false;
  if (userId !== holder) {
    // Only the saved, approved read-only query can access another person's extension.
    if (shared?.holder !== holder || !(kind === "tabs" || kind === "login-state" && args.action === "inspect" ||
        kind === "fetch" && args.method === "GET")) return false;
    await shared.check();
    return true;
  }
  if (isToolOwner(holder)) return true;
  if (!await can(app, userId, "browser.view")) return false;
  switch (kind) {
    case "tabs": return true;
    case "tabs-overview": case "tabs-propose": return can(app, userId, "browser.overview");
    case "read": return can(app, userId, "browser.read");
    case "act": return can(app, userId, "browser.act");
    case "fetch": return await can(app, userId, "browser.fetch") &&
      (["GET", "HEAD"].includes(String(args.method)) || await can(app, userId, "browser.fetch.write"));
    case "replay": return await can(app, userId, "browser.replay") && await can(app, userId, "browser.read") && await can(app, userId, "browser.act");
    case "login-state": return await can(app, userId, "browser.login.view") && (args.action === "inspect" || await can(app, userId, "browser.login.manage"));
  }
}

export class BrowserBridge {
  private browsers = new Map<string, Browser>();
  private jobs = new Map<string, Job>();
  private heldResults = new Map<string, { runId: string; result: Promise<BrowserResult>; permitted: Job["permitted"] }>();

  readonly userId: string;
  constructor(userId: string) { this.userId = userId; }

  async close() {
    for (const job of this.jobs.values()) { job.cleanup.clear(); await this.end(job, { ok: false, error: "服务已关闭" }); }
    this.heldResults.clear();
    for (const b of this.browsers.values()) b.wake?.(false);
  }

  hello(info: BrowserInfo) {
    // Re-announcing settings does not extend presence or discard outstanding tasks.
    const old = this.browsers.get(info.browserId);
    if (old) Object.assign(old, { info, seen: Date.now(), presentAt: null });
    else this.browsers.set(info.browserId, { info, seen: Date.now(), presentAt: null, cancels: [] });
    for (const [id, b] of this.browsers) if (!online(b) && !this.hasJobs(b)) this.browsers.delete(id);
    return { ok: true };
  }
  private hasJobs(b: Browser) { return [...this.jobs.values()].some(j => j.browser === b); }
  list() {
    return [...this.browsers.values()].filter(online).map(b => ({ ...b.info, presence: present(b) }));
  }
  isPresent(id: string) { return present(this.connected(id)); }
  private connected(id: string) {
    const b = this.browsers.get(id);
    if (!b || !online(b)) throw new HttpError(409, offlineMessage);
    return b;
  }
  private take(b: Browser): Packet[] {
    const packets: Packet[] = b.cancels.splice(0);
    const busy = new Set<number>();
    let exclusive = false;
    for (const j of this.jobs.values()) {
      if (j.browser !== b) continue;
      const tab = j.task.tabId;
      if (j.task.kind !== "tabs") {
        const steps = j.task.args.steps as { tab?: unknown; action?: string }[] | undefined;
        const spansTabs = tab === undefined || steps?.some(s => s.action === "open_tab" || (s.tab && s.tab !== "current"));
        const waiting = exclusive || (spansTabs ? busy.size > 0 : busy.has(tab!));
        if (spansTabs) exclusive = true;
        else busy.add(tab!);
        if (waiting) continue;
      }
      if (j.acknowledged) continue;
      j.claimed = true;
      packets.push(j.task);
    }
    return packets;
  }
  async poll(id: string, presence: boolean, signal?: AbortSignal) {
    const b = this.connected(id);
    b.wake?.(false);
    b.seen = Date.now();
    b.presentAt = presence ? b.seen : null;
    for (const job of this.jobs.values()) if (job.browser === b && !await job.permitted()) await this.cancel(job, "浏览器操作授权已变化");
    const tasks = this.take(b);
    if (tasks.length) return { tasks };
    return new Promise<{ tasks: Packet[] }>(resolve => {
      const stop = () => finish(false);
      const timer = setTimeout(stop, 25_000);
      const finish = (deliver = true) => {
        const tasks = deliver ? this.take(b) : [];
        if (deliver && !tasks.length) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        delete b.wake;
        resolve({ tasks });
      };
      b.wake = finish;
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
    });
  }

  async send(ctx: ToolContext, id: string, kind: TaskKind, args: Record<string, unknown>, tabId?: number, expiresAt = Date.now() + ctx.app.config.browserBridge.timeoutSeconds * 1000, skill?: string, title?: string, shared?: SharedRead): Promise<BrowserResult> {
    const browser = this.browsers.get(id);
    if (!browser || !online(browser)) return Promise.resolve({ ok: false, error: offlineMessage });
    if (!ctx.runId) return Promise.resolve({ ok: false, error: "请在本人的助手对话里使用浏览器" });
    if (stopRequested(ctx.runId) || !await one(ctx.app.db, "select 1 from runs where id=? and status='running'", ctx.runId))
      return Promise.resolve({ ok: false, error: "运行已结束，请在当前对话重试" });
    const check = () => permitted(ctx, this.userId, kind, args, shared).catch(() => false);
    if (!await check()) throw new HttpError(403, "本次运行没有对应浏览器的操作权限");
    const capability = kind === "tabs-overview" || kind === "tabs-propose" ? TABS_CAPABILITY : "bridge-v1:" + kind;
    if (!browser.info.capabilities.includes(capability))
      return Promise.resolve({ ok: false, error: "请本人更新 Chrome 扩展，再重新连接浏览器" });
    const ms = expiresAt - Date.now();
    if (ms <= 0) return Promise.resolve({ ok: false, error: "浏览器任务已超时" });
    const source = await one<{ runTitle: string; name: string | null; channel: string | null; conversationId: string | null; conversationTitle: string | null }>(ctx.app.db,
      `select r.title runTitle, u.name, c.channel, c.id conversationId, c.title conversationTitle from runs r
       left join conversations c on c.id=json_extract(r.input,'$.conversationId')
       left join users u on u.id=coalesce(r.user_id,'owner') where r.id=?`, ctx.runId);
    const initiator = source ? { name: source.name?.slice(0, 160), channel: source.channel?.slice(0, 80),
      conversationId: source.conversationId ?? undefined, conversationTitle: source.conversationTitle?.slice(0, 500) } : undefined;
    const task = { runTitle: source?.runTitle.slice(0, 500), initiator, taskId: randomUUID(), runId: ctx.runId, tabId, kind, args, expiresAt,
      ...(kind === "replay" ? { skill } : {}), ...(title ? { title: title.slice(0, 300) } : {}) };
    const page = typeof args.origin === "string" ? URL.parse(args.origin) : null;
    await audit(ctx.app, ctx.userId, "browser.task", kind, { holder: this.userId, runId: ctx.runId, browserId: id, taskId: task.taskId, tabId, host: page?.host, skill: task.skill });
    return new Promise(resolve => {
      const timer = setTimeout(() => dbEvent(() => this.cancel(job, "浏览器任务超时，请检查扩展连接")), ms);
      const job = { task, ctx, browser, permitted: check, resolve, timer, cleanup: new Map<string, () => void>(), claimed: false, acknowledged: false };
      this.jobs.set(task.taskId, job);
      queueMicrotask(() => browser.wake?.());
    });
  }
  /** 交给 HTTP 响应不等于对端收到；只有持久登记领取或最终结果才结束重发。 */
  acknowledge(id: string, taskId: string) {
    const job = this.claimed(id, taskId);
    if (!job) throw new HttpError(409, "任务已失效，请丢弃任务");
    job.acknowledged = true;
    return { ok: true };
  }
  /** 在场变化独立于长轮询，不中止可能携带任务的响应。 */
  presence(id: string, value: boolean) {
    const b = this.connected(id);
    b.seen = Date.now(); b.presentAt = value ? b.seen : null;
    return { ok: true };
  }
  claimed(id: string, taskId?: string, runId?: string) {
    const b = this.browsers.get(id);
    const job = taskId ? this.jobs.get(taskId) : [...this.jobs.values()].find(j => j.claimed && j.browser === b && j.task.runId === runId);
    return job?.claimed && job.task.expiresAt > Date.now() && job.browser === b && (!runId || job.task.runId === runId) ? job : undefined;
  }
  hold(job: Job, askId: string, cancel: () => unknown, progress?: Record<string, unknown>) {
    job.cleanup.set(askId, cancel);
    const { taskId, runId } = job.task;
    if (this.heldResults.has(taskId)) return;
    const value = { ok: false, error: "在等本人批准", result: { ...progress, reason: "pending" } };
    job.resolve({ ...limited(job.task.kind === "replay" ? normalizeReplayResult(job.task, value) : value), askId, taskId });
    // end() now delivers the outcome to browser_wait, even if the extension finishes first.
    const result = new Promise<BrowserResult>(resolve => { job.resolve = resolve; });
    this.heldResults.set(taskId, { runId, result, permitted: job.permitted });
  }
  waiting(runId: string | null | undefined) {
    return !!runId && [...this.heldResults.values()].some(h => h.runId === runId);
  }
  async wait(runId: string | null, taskId: string): Promise<BrowserResult | undefined> {
    const held = this.heldResults.get(taskId);
    if (!held || held.runId !== runId) return { ok: false, error: "本轮没有这个待领取结果的浏览器任务" };
    if (!await held.permitted()) throw new HttpError(403, "原浏览器操作权限已撤回");
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([held.result, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 15_000); })]);
      if (result) this.heldResults.delete(taskId);
      return result;
    } finally { clearTimeout(timer); }
  }
  async result(taskId: string, value: BrowserResult) {
    const job = this.jobs.get(taskId);
    if (!job?.claimed) throw new HttpError(409, "任务已失效，请丢弃结果");
    if (!await job.permitted()) {
      await this.cancel(job, "浏览器操作权限已撤回");
      throw new HttpError(403, "浏览器操作权限已撤回");
    }
    // 全部标签页快照最多 300 行，字段上限合计可超过普通结果的 200 KB。
    await this.end(job, limited(job.task.kind === "replay" ? normalizeReplayResult(job.task, value) : value, job.task.kind === "tabs-overview" ? 4 * 1024 * 1024 : 200_000));
    return { ok: true };
  }
  private async end(job: Job, value: BrowserResult) {
    clearTimeout(job.timer);
    this.jobs.delete(job.task.taskId);
    for (const close of job.cleanup.values()) await close();
    job.resolve(value);
    queueMicrotask(() => job.browser.wake?.());
  }
  private async cancel(job: Job, error: string) {
    if (job.claimed) {
      const { runId, taskId } = job.task;
      job.browser.cancels.push({ kind: "cancel", runId, taskId });
    }
    await this.end(job, { ok: false, error });
  }
  async cancelRun(id: string) {
    for (const job of this.jobs.values()) if (job.task.runId === id) await this.cancel(job, "这次运行已结束，请停止浏览器操作");
    for (const [taskId, held] of this.heldResults) if (held.runId === id) this.heldResults.delete(taskId);
  }
}

const bridges = new WeakMap<App, Map<string, BrowserBridge>>();
export function browserBridge(app: App, userId: string) {
  let accounts = bridges.get(app);
  if (!accounts) {
    const registered = new Map<string, BrowserBridge>();
    accounts = registered;
    bridges.set(app, registered);
    const onEvent = (event: AppEvent) => dbTurnAtFirstQuery(async () => {
      if (event.type === "run" && ["done", "failed", "cancelled"].includes(event.status)) await cancelBrowserRun(app, event.runId);
    });
    app.events.on("event", onEvent);
    app.events.once("close", () => dbTurnAtFirstQuery(async () => {
      app.events.off("event", onEvent);
      for (const bridge of registered.values()) await bridge.close();
      bridges.delete(app);
    }));
  }
  let bridge = accounts.get(userId);
  if (!bridge) { bridge = new BrowserBridge(userId); accounts.set(userId, bridge); }
  return bridge;
}
export async function cancelBrowserRun(app: App, id: string) {
  for (const bridge of bridges.get(app)?.values() ?? []) await bridge.cancelRun(id);
}
