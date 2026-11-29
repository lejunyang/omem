import type { ElementContext } from "./element-context.ts";
import type { WatchPatch, WatchTask, WatchWhenClosed } from "./watch-task.ts";

export interface WatchCreateInput {
  url: string;
  tabId?: number;
  element: Pick<ElementContext, "path" | "attributes" | "name" | "heading">;
  label?: string;
  condition: string;
  intervalMinutes?: number;
  whenClosed: WatchWhenClosed;
  space?: string;
}

export type WatchMessage =
  | { type: "omem-watch:list"; tabId?: number }
  | { type: "omem-watch:create"; input: WatchCreateInput }
  | { type: "omem-watch:update"; id: string; patch: WatchPatch }
  | { type: "omem-watch:pause"; id: string; paused: boolean }
  | { type: "omem-watch:delete" | "omem-watch:check"; id: string }
  | { type: "omem-watch:highlight"; id: string; tabId?: number };

export type WatchOutcome = "checked" | "skipped" | "no_permission" | "deferred" | "invalid";
export type WatchResponse =
  | { ok: true; tasks: WatchTask[] }
  | { ok: true; task: WatchTask; outcome?: WatchOutcome }
  | { ok: true; id: string }
  | { ok: true; highlighted: true }
  | { ok: false; error: string };

export const WATCH_CHANGED = "omem-watch:changed";
/** 收到后按当前筛选重新 list，避免把正文广播给其他扩展页面。 */
export interface WatchChanged { type: typeof WATCH_CHANGED }

export function isWatchMessage(message: unknown): message is WatchMessage {
  const type = (message as { type?: unknown } | null)?.type;
  return type === "omem-watch:list" || type === "omem-watch:create" || type === "omem-watch:update" ||
    type === "omem-watch:pause" || type === "omem-watch:delete" || type === "omem-watch:check" ||
    type === "omem-watch:highlight";
}
