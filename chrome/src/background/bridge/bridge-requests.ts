import type { GateCompletion } from "../../shared/bridge/bridge-hook.ts";
import type { BridgeRequest } from "../../shared/bridge/bridge-protocol.ts";

export const DOCUMENT_RESULT_WAIT_MS = 2500;
export interface RequestDocument { documentId?: string; frameId?: number }
export interface NetworkReceipt { id: string; method: string; url: string; source: "webRequest" | "gate"; outcome: "response" | "unknown" | "not_sent" | "unverified"; status?: number }
interface PendingRequest {
  id: string; document: RequestDocument; method: string; url: string; approved: boolean;
  sending: boolean; ambiguous: boolean;
  done: Promise<void>; resolve(): void; left: boolean; pageError?: string; timer?: ReturnType<typeof setTimeout>;
  network?: { id: string; status?: number; error?: string };
}
/** 请求属于原文档；文档离开后只用可对应的浏览器网络结果，不能等一个已消失的页面回包。 */
export function createBridgeRequests(signal: AbortSignal, onError: (error: string) => void) {
  const requests = new Map<string, PendingRequest>();
  const receipts: NetworkReceipt[] = [];
  function start(id: string, document: RequestDocument, request: Pick<BridgeRequest, "method" | "url">) {
    if (requests.has(id)) throw new Error("这笔请求已经登记");
    signal.throwIfAborted();
    let resolve!: () => void;
    const done = new Promise<void>(r => { resolve = r; });
    const url = new URL(request.url); url.hash = "";
    requests.set(id, { id, document, method: request.method, url: url.href, approved: false, sending: false, ambiguous: false, left: false, done, resolve });
  }
  function end(request: PendingRequest, error?: string) {
    if (error) onError(error);
    clearTimeout(request.timer); requests.delete(request.id); request.resolve();
  }
  function finish(value: GateCompletion, document: RequestDocument) {
    const request = requests.get(value.id);
    if (!request || request.document.documentId !== document.documentId || request.document.frameId !== document.frameId) return;
    // 同址发送也可能先收到旧页错误；归属不明仍须保留逐笔状态，不能当作未登记的失败清掉。
    if (!value.ok && (request.network || request.ambiguous)) {
      request.pageError = value.error ?? "页面请求失败";
      if (request.left && request.network && (request.network.status !== undefined || request.network.error)) departedResult(request);
      else waitForNetwork(request);
      return;
    }
    end(request, value.ok ? undefined : value.error ?? "页面请求失败，任务已停下");
  }
  /** Mock 中的许可不是网络候选；onSendHeaders 只在实际发送入口间唯一匹配。 */
  function sent(value: RequestDocument & { requestId: string; method: string; url: string }) {
    const candidates = [...requests.values()].filter(r => r.sending && !r.network && r.document.documentId === value.documentId &&
      r.document.frameId === value.frameId && r.method === value.method && r.url === value.url);
    if (candidates.length === 1 && !candidates[0]!.ambiguous) candidates[0]!.network = { id: value.requestId };
    else for (const request of candidates) request.ambiguous = true;
  }
  /** 确认原文档的获准请求已到原生入口；这仍不等同于浏览器确实发出。 */
  function sending(id: string, document: RequestDocument) {
    const request = requests.get(id);
    if (!request || !request.approved || request.left || request.document.documentId !== document.documentId || request.document.frameId !== document.frameId) throw new Error("原请求或文档已失效，请求未发送");
    request.sending = true;
  }
  function departedResult(request: PendingRequest) {
    const network = request.network;
    const known = network && network.status !== undefined;
    if (!request.left && request.pageError && known) { end(request, request.pageError); return; }
    if (network) {
      receipts.push({ id: request.id, method: request.method, url: request.url, source: "webRequest", outcome: known ? "response" : "unknown",
        ...(known && { status: network.status }) });
    } else receipts.push({ id: request.id, method: request.method, url: request.url, source: "gate", outcome: request.sending ? "unverified" : "not_sent" });
    if (!known) {
      const error = network ? `${request.method} 请求已发出、结果未知：未核对到对应响应头` : request.sending ? `${request.method} 请求的发送状态未核对` : `${request.method} 请求的原文档已离开，请求未发出`;
      end(request, request.pageError ? `${error}；页面错误：${request.pageError}` : error);
    } else if (network.status! >= 300 && network.status! < 400) {
      end(request, "写请求发生重定向，新地址需要单独判定，请求已停下");
    } else if (network.status! >= 400) end(request, `${request.method} 请求已发出，服务器返回 HTTP ${network.status}`);
    else end(request);
  }
  function response(requestId: string, result: { status?: number; error?: string }) {
    for (const request of [...requests.values()]) if (request.network?.id === requestId) {
      Object.assign(request.network, result);
      if ((request.left || request.pageError) && (request.network.status !== undefined || request.network.error)) departedResult(request);
    }
  }
  function waitForNetwork(request: PendingRequest) {
    if (request.timer === undefined) request.timer = setTimeout(() => departedResult(request), DOCUMENT_RESULT_WAIT_MS);
  }
  /** 导航后最多再等 2.5 秒，仍受任务原截止时间限制；已有响应头就直接核对。 */
  function documentLeft(immediate = false) {
    for (const request of [...requests.values()]) {
      request.left = true;
      if (immediate || !request.sending || (request.network && (request.network.status !== undefined || request.network.error))) { departedResult(request); continue; }
      waitForNetwork(request);
    }
  }
  function close() {
    signal.removeEventListener("abort", close);
    for (const request of requests.values()) { clearTimeout(request.timer); request.resolve(); }
    requests.clear();
  }
  signal.addEventListener("abort", close, { once: true });
  return { start, finish, sending, sent, response, documentLeft, close,
    approve(id: string) { const request = requests.get(id); if (request) request.approved = true; },
    /** 判定拒掉、但不算任务失败的请求（名单外的写）：直接撤掉登记，不报错。 */
    drop(id: string) { const request = requests.get(id); if (request) end(request); },
    receipts: () => [...receipts], pending: () => [...requests.values()].map(r => r.done) };
}
