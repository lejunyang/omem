/**
 * Messages between the plugin's two halves: the main thread (code.ts, in Figma's sandbox: layers, no
 * network) and the window (ui.ts, an iframe: network, no layers). And the shape of a task from omem
 * (src/loops/uidesign/figma-plugin/channel.ts on the host).
 */

export type TaskKind = "selection" | "draw" | "annotate" | "read";
export type Task = { taskId: string; kind: TaskKind; args: Record<string, unknown>; expiresAt: number; title: string; runId: string | null; by: string };
export type TaskResult = { ok: boolean; result?: Record<string, unknown>; error?: string };
/** One existing layer a draw would change, as the designer sees it before confirming. */
export type ChangeItem = { node: string; name: string; page: string; what: string[]; why?: string; missing?: boolean };
export type FileContext = {
  fileKey: string | null;
  fileName: string;
  page: { id: string; name: string };
  selection: { count: number; names: string[] };
  editor: string;
};

/** Window → main thread. */
export type ToMain =
  | { type: "ready" }
  | { type: "store"; key: string; value: unknown }
  | { type: "run"; task: Task }
  | { type: "cancel"; taskId: string }
  | { type: "confirm-answer"; taskId: string; ok: boolean }
  | { type: "clear-labels" }
  | { type: "notify"; text: string; error?: boolean };

/** Main thread → window. */
export type ToUi =
  | { type: "init"; stored: Record<string, unknown>; context: FileContext; version: string }
  | { type: "context"; context: FileContext }
  | { type: "done"; taskId: string; result: TaskResult }
  | { type: "confirm"; taskId: string; title: string; items: ChangeItem[]; expiresAt: number }
  | { type: "confirm-closed"; taskId: string }
  | { type: "cleared"; count: number };

export const STORE_KEYS = { token: "omem.token", base: "omem.base", user: "omem.user" } as const;
