/**
 * The task channel to omem's Figma plugin (docs/v2/loops/ui-design.md §9.3), the way the browser extension's
 * works (remote/browser-bridge.ts): the plugin says hello, long-polls for tasks and posts each result;
 * omem never connects to it. Everything is in memory: a task lives as long as the tool call waiting
 * for it, and a restart ends both (the call fails, nothing is left half done on omem's side).
 *
 * A plugin is paired with one person (pairing.ts). It gets only the tasks of that person's tool calls,
 * and only that person's calls can reach it: nobody draws on someone else's canvas.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { App, AppEvent } from "../../../core/app.ts";
import { userName } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";

export const helloSchema = z.object({
  /** One run of the plugin (a Figma window): a plugin open in two files is two sessions of one pairing. */
  session: z.string().uuid(),
  fileKey: z.string().max(100).nullable().optional(),
  fileName: z.string().max(300),
  page: z.object({ id: z.string().max(100), name: z.string().max(300) }),
  version: z.string().max(40),
  selection: z.object({ count: z.number().int().min(0), names: z.array(z.string().max(200)).max(10) }).optional(),
  editor: z.string().max(40).optional(),
});
export type PluginHello = z.infer<typeof helloSchema>;
export const presenceSchema = z.object({
  session: z.string().uuid(),
  page: helloSchema.shape.page.optional(),
  selection: helloSchema.shape.selection,
  /** The plugin is waiting for the designer to confirm changes (shown in the status). */
  confirming: z.boolean().optional(),
});

export type CanvasTaskKind = "selection" | "draw" | "annotate" | "read";
export type CanvasTask = { taskId: string; kind: CanvasTaskKind; args: Record<string, unknown>; expiresAt: number; title: string; runId: string | null; by: string };
export type CanvasResult = { ok: boolean; result?: Record<string, unknown>; error?: string };
type Packet = CanvasTask | { kind: "cancel"; taskId: string };

type Connection = {
  key: string; pairingId: string; userId: string; info: PluginHello; seen: number; activeAt: number; confirming: boolean;
  cancels: string[]; wake?: (deliver?: boolean) => void;
};
type Job = { task: CanvasTask; conn: Connection; claimed: boolean; resolve: (r: CanvasResult) => void; timer: NodeJS.Timeout };

/** A plugin that has not polled for this long is closed (a poll waits 25 seconds). */
const ONLINE_MS = 60_000;
const POLL_MS = 25_000;
/** Results carry node trees and a few images. */
export const RESULT_LIMIT = 24 * 1024 * 1024;

export async function offlineText(app: App, userId: string) {
  return `${await userName(app, userId) || "你"}的 Figma 插件没开着：请在 Figma 里从菜单启动 omem 插件（Plugins → omem），开着的时候才能读选中、画图和标注`;
}

export class FigmaPluginChannel {
  private conns = new Map<string, Connection>();
  private jobs = new Map<string, Job>();
  private app: App;
  constructor(app: App) {
    this.app = app;
    const onEvent = (event: AppEvent) => {
      if (event.type === "run" && ["done", "failed", "cancelled"].includes(event.status)) this.cancelRun(event.runId);
    };
    app.events.on("event", onEvent);
    app.events.once("close", () => {
      app.events.off("event", onEvent);
      for (const job of [...this.jobs.values()]) this.end(job, { ok: false, error: "服务已关闭" });
      for (const c of this.conns.values()) c.wake?.(false);
    });
  }

  private online = (c: Connection) => Date.now() - c.seen <= ONLINE_MS;
  private key = (pairingId: string, session: string) => `${pairingId}:${session}`;

  hello(who: { pairingId: string; userId: string }, info: PluginHello) {
    const key = this.key(who.pairingId, info.session);
    const old = this.conns.get(key);
    const at = Date.now();
    if (old) Object.assign(old, { info, seen: at, activeAt: at });
    else this.conns.set(key, { key, pairingId: who.pairingId, userId: who.userId, info, seen: at, activeAt: at, confirming: false, cancels: [] });
    for (const [k, c] of this.conns) if (!this.online(c) && ![...this.jobs.values()].some((j) => j.conn === c)) this.conns.delete(k);
    return { ok: true, pollMs: POLL_MS };
  }

  private connected(who: { pairingId: string }, session: string) {
    const c = this.conns.get(this.key(who.pairingId, session));
    if (!c || !this.online(c)) throw new HttpError(409, "插件的连接已经断了：重新连接（插件会自动重新打招呼）");
    return c;
  }

  presence(who: { pairingId: string }, input: z.infer<typeof presenceSchema>) {
    const c = this.connected(who, input.session);
    c.seen = c.activeAt = Date.now();
    if (input.page) c.info.page = input.page;
    if (input.selection) c.info.selection = input.selection;
    if (input.confirming !== undefined) c.confirming = input.confirming;
    return { ok: true };
  }

  private take(c: Connection): Packet[] {
    const packets: Packet[] = c.cancels.splice(0).map((taskId) => ({ kind: "cancel", taskId }));
    for (const j of this.jobs.values()) {
      if (j.conn !== c || j.claimed) continue;
      j.claimed = true;
      packets.push(j.task);
    }
    return packets;
  }

  async poll(who: { pairingId: string }, session: string, signal?: AbortSignal): Promise<{ tasks: Packet[] }> {
    const c = this.connected(who, session);
    c.wake?.(false);
    c.seen = Date.now();
    const tasks = this.take(c);
    if (tasks.length) return { tasks };
    return new Promise((resolve) => {
      const stop = () => finish(false);
      const timer = setTimeout(stop, POLL_MS);
      const finish = (deliver = true) => {
        const tasks = deliver ? this.take(c) : [];
        if (deliver && !tasks.length) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        if (c.wake === finish) delete c.wake;
        resolve({ tasks });
      };
      c.wake = finish;
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
    });
  }

  /** A task's result; only the plugin the task was given to may answer it. */
  result(who: { pairingId: string }, taskId: string, value: CanvasResult) {
    const job = this.jobs.get(taskId);
    if (!job?.claimed || job.conn.pairingId !== who.pairingId) throw new HttpError(409, "任务已失效，请丢弃结果");
    this.end(job, value);
    return { ok: true };
  }

  /** The person's plugins that are open now, most recently active first. */
  open(userId: string) {
    return [...this.conns.values()].filter((c) => c.userId === userId && this.online(c)).sort((a, b) => b.activeAt - a.activeAt)
      .map((c) => ({ key: c.key, pairingId: c.pairingId, ...c.info, confirming: c.confirming, busy: [...this.jobs.values()].filter((j) => j.conn === c).map((j) => j.task.kind) }));
  }

  /** The open plugin a call goes to: the one with this file (key or name) when asked, else the most recently active. */
  async pick(userId: string, file?: string) {
    const list = this.open(userId);
    if (!list.length) throw new HttpError(409, await offlineText(this.app, userId));
    if (!file?.trim()) return list[0];
    const want = file.trim();
    const hit = list.find((c) => c.fileKey === want || c.fileName === want || (c.fileKey && want.includes(`/${c.fileKey}`)));
    if (!hit) throw new HttpError(409, `插件开着的文件里没有「${want}」：开着的是 ${list.map((c) => `「${c.fileName}」`).join("、")}`);
    return hit;
  }

  /**
   * Give a task to one of the person's open plugins and wait for its result. A plugin that is not open
   * answers at once (no waiting); a task not answered in time fails and the plugin is told to drop it.
   */
  async send(input: { userId: string; runId: string | null; kind: CanvasTaskKind; args: Record<string, unknown>; title: string; file?: string; timeoutMs: number }): Promise<CanvasResult> {
    let target: Awaited<ReturnType<FigmaPluginChannel["pick"]>>;
    try {
      target = await this.pick(input.userId, input.file);
    } catch (e) {
      return Promise.resolve({ ok: false, error: (e as Error).message });
    }
    const conn = this.conns.get(target.key)!;
    const task: CanvasTask = { taskId: randomUUID(), kind: input.kind, args: input.args, expiresAt: Date.now() + input.timeoutMs, title: input.title.slice(0, 200), runId: input.runId, by: input.userId };
    return new Promise((resolve) => {
      const job: Job = { task, conn, claimed: false, resolve, timer: setTimeout(() => this.cancel(job, `Figma 插件 ${Math.round(input.timeoutMs / 1000)} 秒内没有回音（插件关了、电脑睡了，或在等确认没人点）：没有执行`), input.timeoutMs) };
      this.jobs.set(task.taskId, job);
      queueMicrotask(() => conn.wake?.());
    });
  }

  private end(job: Job, value: CanvasResult) {
    clearTimeout(job.timer);
    this.jobs.delete(job.task.taskId);
    job.resolve(value);
  }
  private cancel(job: Job, error: string) {
    if (job.claimed) { job.conn.cancels.push(job.task.taskId); queueMicrotask(() => job.conn.wake?.()); }
    this.end(job, { ok: false, error });
  }
  cancelRun(runId: string) {
    for (const job of [...this.jobs.values()]) if (job.task.runId === runId) this.cancel(job, "这次运行已结束，Figma 插件的任务取消了");
  }
  /** A revoked pairing: its plugins are dropped and their tasks fail. */
  forget(pairingId: string) {
    for (const job of [...this.jobs.values()]) if (job.conn.pairingId === pairingId) this.end(job, { ok: false, error: "插件的配对已作废" });
    for (const [k, c] of this.conns) if (c.pairingId === pairingId) { c.wake?.(false); this.conns.delete(k); }
  }
}

const channels = new WeakMap<App, FigmaPluginChannel>();
export function figmaPluginChannel(app: App) {
  let c = channels.get(app);
  if (!c) { c = new FigmaPluginChannel(app); channels.set(app, c); }
  return c;
}
