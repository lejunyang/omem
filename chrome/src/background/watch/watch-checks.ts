import type { WatchOutcome } from "../../shared/watch/watch-messages.ts";
import { WATCH_MISSING_LIMIT, type StoredWatchTask, type WatchCheckState } from "../../shared/watch/watch-task.ts";
import type { WatchApi } from "./watch-omem.ts";
import type { WatchRead } from "./watch-page.ts";

export const WATCH_PARALLEL = 3;
const MINUTE = 60_000;
const HEARTBEAT = 30 * MINUTE;

export interface WatchTicket { task: StoredWatchTask; check: boolean }

function dueAt(task: StoredWatchTask): number {
  const last = task.lastAttemptAt ?? task.lastCheckedAt;
  return last === undefined ? 0 : last + task.intervalMinutes * MINUTE;
}

/** 先查最早到期的。跳过和没权限也记尝试时间，排在后面的任务才不会一直轮不到。 */
export function selectWatchBatch(tasks: StoredWatchTask[], now: number): WatchTicket[] {
  const due = tasks.filter((task) => !task.paused && task.state !== "invalid" && dueAt(task) <= now)
    .sort((a, b) => dueAt(a) - dueAt(b)).slice(0, WATCH_PARALLEL);
  // 三项上限只限制读页。到期任务持续占满时，失效和暂停任务仍要有机会补报。
  const pending = tasks.filter((task) => !due.includes(task) && (task.pendingChange || task.pendingCheck));
  return [...due.map((task) => ({ task, check: true })), ...pending.map((task) => ({ task, check: false }))];
}

function queueCheck(task: StoredWatchTask, at: number, state: WatchCheckState): void {
  const last = task.reportedCheck;
  // 连接中断期间只留当前状态；如果回到服务器已知的状态，也不补报过时的检查结果。
  task.pendingCheck = !last || last.state !== state || at - last.at >= HEARTBEAT
    ? { at, state }
    : undefined;
}

/** 一次读页的结果先落盘，后发网络请求，worker 重启后可以接着发。 */
export function observeWatch(task: StoredWatchTask, read: WatchRead, at: number): { task: StoredWatchTask; outcome: WatchOutcome } {
  if (read.kind === "deferred") return { task, outcome: "deferred" };
  const next = { ...task, lastAttemptAt: at };
  if (read.kind === "skipped") return { task: next, outcome: "skipped" };
  if (read.kind === "no_permission") {
    next.state = "no_permission";
    next.stateReason = "请先授权这个站点";
    return { task: next, outcome: "no_permission" };
  }
  next.lastCheckedAt = at;
  if (read.kind === "missing") {
    next.missingCount += 1;
    next.state = next.missingCount >= WATCH_MISSING_LIMIT ? "invalid" : "missing";
    next.stateReason = read.reason;
    queueCheck(next, at, next.state);
    return { task: next, outcome: next.state === "invalid" ? "invalid" : "checked" };
  }
  next.state = "ok";
  next.stateReason = undefined;
  next.missingCount = 0;
  const { text, hash, truncated } = read.value;
  if (task.baselineHash && hash !== task.baselineHash) {
    const change = { at, url: task.url, oldText: task.baselineText, newText: text };
    next.lastChangedAt = at;
    next.lastChange = change;
    next.pendingChange = change;
    // 上一次变化的处理结果不属于这一次：清掉，界面改说“还在判断”，等 omem 的新结果
    next.lastResult = undefined;
  }
  next.baselineHash = hash;
  next.baselineText = text;
  next.baselineTruncated = truncated;
  queueCheck(next, at, "ok");
  return { task: next, outcome: "checked" };
}

export function watchOffline(task: StoredWatchTask): StoredWatchTask {
  if (task.state === "invalid" || task.state === "no_permission" || task.state === "offline") return task;
  return { ...task, state: "offline", stateReason: task.stateReason ?? "没连上 omem，上报会在连接恢复后补发" };
}

export function watchOnline(task: StoredWatchTask): StoredWatchTask {
  if (task.state !== "offline") return task;
  return {
    ...task,
    state: task.missingCount ? "missing" : "ok",
    stateReason: task.missingCount ? task.stateReason : undefined
  };
}

/** 分别确认两种报告。变化报错也要尝试把任务的失效状态发给 omem。 */
export async function reportWatch(task: StoredWatchTask, api: WatchApi | undefined): Promise<StoredWatchTask> {
  if (!api || !task.ruleId) return watchOffline(task);
  if (!task.pendingChange && !task.pendingCheck) return task;
  const next = { ...task };
  if (task.pendingChange) {
    try {
      const eventId = (await api.changed(task.id, task.pendingChange))?.eventId;
      // 记下 omem 给这次变化的事件 id：处理结果（lastResult.eventId）按它对上“上次变化”那一块；
      // 补发的是更早的一次（lastChange 已经是更新的那次）时不挂到新的上面
      if (eventId && next.lastChange?.at === task.pendingChange.at) next.lastChange = { ...next.lastChange, eventId };
      next.pendingChange = undefined;
    } catch {
      // 保留最新一条；下次唤醒仍有机会补发。
    }
  }
  if (task.pendingCheck) {
    try {
      await api.checked(task.id, task.pendingCheck);
      next.reportedCheck = task.pendingCheck;
      next.pendingCheck = undefined;
    } catch {
      // 心跳的成功时间只在服务器确认后推进。
    }
  }
  return next.pendingChange || next.pendingCheck ? watchOffline(next) : watchOnline(next);
}
