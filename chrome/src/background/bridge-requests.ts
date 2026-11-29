import type { GateCompletion } from "../shared/bridge-hook.ts";

export interface RequestDocument { documentId?: string; frameId?: number }
/** 判定结束不代表请求完成；收尾保留原任务，直到页面交回发送结果或任务撤销。 */
export function createBridgeRequests(signal: AbortSignal, onError: (error: string) => void) {
  const requests = new Map<string, { document: RequestDocument; done: Promise<void>; resolve(): void }>();
  function start(id: string, document: RequestDocument) {
    if (requests.has(id)) throw new Error("这笔请求已经登记");
    signal.throwIfAborted();
    let resolve!: () => void;
    const done = new Promise<void>(r => { resolve = r; });
    requests.set(id, { document, done, resolve });
  }
  function finish(value: GateCompletion, document: RequestDocument) {
    const request = requests.get(value.id);
    if (!request || request.document.documentId !== document.documentId || request.document.frameId !== document.frameId) return;
    if (!value.ok) onError(value.error ?? "页面请求失败，任务已停下");
    requests.delete(value.id); request.resolve();
  }
  function close() {
    signal.removeEventListener("abort", close);
    for (const request of requests.values()) request.resolve();
    requests.clear();
  }
  signal.addEventListener("abort", close, { once: true });
  return { start, finish, close, pending: () => [...requests.values()].map(r => r.done) };
}
