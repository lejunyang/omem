/**
 * The plugin's main thread (Figma's sandbox: the layers, no network). It shows the window (ui.ts),
 * runs the tasks the window hands it (executor.ts), asks the window to show changes to existing
 * layers for confirmation, keeps the token in clientStorage, and tells the window when the page or
 * the selection changes. It stops when the plugin is closed: nothing runs in the background.
 */
import type { PluginAPI } from "./figma-api.d.ts";
import { clearMarks, runTask } from "./executor.ts";
import { STORE_KEYS, type ChangeItem, type FileContext, type ToMain, type ToUi } from "./protocol.ts";

declare const figma: PluginAPI;
declare const __html__: string;
declare const __PLUGIN_VERSION__: string;

const post = (m: ToUi) => figma.ui.postMessage(m);
const confirms = new Map<string, (answer: "yes" | "no" | "timeout") => void>();

function context(): FileContext {
  const sel = figma.currentPage.selection;
  return {
    fileKey: figma.fileKey ?? null,
    fileName: figma.root.name,
    page: { id: figma.currentPage.id, name: figma.currentPage.name },
    selection: { count: sel.length, names: sel.slice(0, 10).map((n) => n.name) },
    editor: figma.editorType ?? "figma",
  };
}

figma.showUI(__html__, { width: 320, height: 480, title: "omem", themeColors: true });

figma.ui.onmessage = async (raw: unknown) => {
  const m = raw as ToMain;
  if (m.type === "ready") {
    const stored: Record<string, unknown> = {};
    for (const k of Object.values(STORE_KEYS)) stored[k] = await figma.clientStorage.getAsync(k);
    post({ type: "init", stored, context: context(), version: __PLUGIN_VERSION__ });
  } else if (m.type === "store") {
    if (m.value === null || m.value === undefined) await figma.clientStorage.deleteAsync(m.key);
    else await figma.clientStorage.setAsync(m.key, m.value);
  } else if (m.type === "run") {
    const task = m.task;
    const confirm = (items: ChangeItem[]) => new Promise<"yes" | "no" | "timeout">((resolve) => {
      const wait = Math.max(0, task.expiresAt - Date.now() - 2000);
      const timer = setTimeout(() => finish("timeout"), wait);
      const finish = (a: "yes" | "no" | "timeout") => {
        clearTimeout(timer);
        confirms.delete(task.taskId);
        post({ type: "confirm-closed", taskId: task.taskId });
        resolve(a);
      };
      confirms.set(task.taskId, finish);
      post({ type: "confirm", taskId: task.taskId, title: task.title, items, expiresAt: task.expiresAt });
    });
    const result = await runTask(figma, task, confirm);
    post({ type: "done", taskId: task.taskId, result });
    if (result.ok && (task.kind === "draw" || task.kind === "annotate")) post({ type: "context", context: context() });
  } else if (m.type === "cancel") {
    confirms.get(m.taskId)?.("timeout");
  } else if (m.type === "confirm-answer") {
    confirms.get(m.taskId)?.(m.ok ? "yes" : "no");
  } else if (m.type === "clear-labels") {
    figma.commitUndo();
    const count = clearMarks(figma);
    figma.commitUndo();
    post({ type: "cleared", count });
  } else if (m.type === "notify") {
    figma.notify(m.text, { error: m.error, timeout: 4000 });
  }
};

figma.on("selectionchange", () => post({ type: "context", context: context() }));
figma.on("currentpagechange", () => post({ type: "context", context: context() }));
