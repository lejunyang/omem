import { HOOK_EVENT_BODY, HOOK_EVENT_RECORDING, type HookBodyPayload, type HookRecordingState } from "../../shared/network/page-hook-protocol.ts";
import { BODY_LIMIT, wantsBody } from "../../shared/recording/recording.ts";

export const BODY_READ_LIMIT = 512 * 1024;
export const BODY_READ_TIMEOUT_MS = 5000;
export const PENDING_TAP_LIMIT = 128;
export const PENDING_BODY_BYTES = 4 * 1024 * 1024;

/** 没有结束的流无法提前识别：最多等五秒，取消克隆并丢掉不完整材料，原响应不受影响。 */
export async function readResponseBody(response: Response, signal: AbortSignal): Promise<{ body: string; truncated: boolean } | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  let expired = signal.aborted;
  const cancel = () => {
    expired = true;
    // tee 的 cancel 可能等原响应读完才 resolve，不能 await 它。
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, BODY_READ_TIMEOUT_MS);
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  let truncated = false;
  try {
    if (expired) cancel();
    while (!expired) {
      const { done, value } = await reader.read();
      if (expired) return null;
      if (done) break;
      const part = value.subarray(0, BODY_READ_LIMIT - size);
      size += part.byteLength;
      const decoded = decoder.decode(part, { stream: true });
      truncated ||= text.length + decoded.length > BODY_LIMIT;
      text = (text + decoded).slice(0, BODY_LIMIT);
      if (size >= BODY_READ_LIMIT) {
        truncated = true;
        void reader.cancel().catch(() => undefined);
        break;
      }
    }
    if (expired) return null;
    const tail = decoder.decode();
    truncated ||= text.length + tail.length > BODY_LIMIT;
    return { body: (text + tail).slice(0, BODY_LIMIT), truncated };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

type BodyMaterial = Omit<HookBodyPayload, "sessionId">;

/** fetch/XHR 共用握手、区间筛选和清理；只在初次状态待确认时限制数量、预算和等待。 */
export function createBodyTap(stateEvent = HOOK_EVENT_RECORDING, bodyEvent = HOOK_EVENT_BODY, initiallyOff = false) {
  // undefined 是新文档尚未完成握手，sessionId 为 null 是后台已确认关闭。
  let recording: HookRecordingState | undefined = initiallyOff ? { tapBodies: false, sessionId: null, since: null } : undefined;
  let pendingBytes = 0;
  const taps = new Map<object, { settle(): void; cancel(): void }>();
  document.addEventListener(stateEvent, (event) => {
    const json = (event as CustomEvent).detail;
    if (typeof json !== "string" || json.length > 200) return;
    try {
      const state = JSON.parse(json) as HookRecordingState;
      if (typeof state.tapBodies !== "boolean" || !(state.sessionId === null || (typeof state.sessionId === "string" && state.sessionId.length <= 100))) return;
      if (state.tapBodies && (!state.sessionId || !Number.isFinite(state.since) || state.since! < 0)) return;
      if (!state.tapBodies && (state.sessionId !== null || state.since !== null)) return;
      if (recording?.sessionId === state.sessionId && recording.since === state.since) return;
      // 初次确认保留首屏请求；停止、换录制或接着录时取消上一段的监听和克隆。
      if (recording) for (const entry of taps.values()) entry.cancel();
      recording = state;
      for (const entry of taps.values()) entry.settle();
    } catch {
      // 页面能伪造开关；后台仍按发送标签页和录制 ID 核验，只收录制材料。
    }
  });

  /** 先占握手预算再装监听 / clone，完成后也留在队列里等确认，取消时释放材料引用。 */
  function track(key: object, at: number, bytes: number, cleanup: () => void = () => undefined) {
    taps.get(key)?.cancel();
    if (recording && (!recording.sessionId || at < recording.since!)) return;
    if (!recording && (taps.size >= PENDING_TAP_LIMIT || pendingBytes + bytes > PENDING_BODY_BYTES)) return;
    const controller = new AbortController();
    let reserved = recording ? 0 : bytes;
    pendingBytes += reserved;
    let material: (() => BodyMaterial | null) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const releaseBudget = () => { pendingBytes -= reserved; reserved = 0; clearTimeout(timer); };
    const cancel = () => {
      releaseBudget();
      material = undefined;
      taps.delete(key);
      controller.abort();
      cleanup();
    };
    const settle = () => {
      if (!recording) return;
      releaseBudget();
      if (!recording.sessionId || at < recording.since!) { cancel(); return; }
      if (!material) return;
      const payload = material();
      if (payload) document.dispatchEvent(new CustomEvent(bodyEvent, { detail: JSON.stringify({ ...payload, sessionId: recording.sessionId }) }));
      cancel();
    };
    taps.set(key, { settle, cancel });
    if (!recording) timer = setTimeout(cancel, BODY_READ_TIMEOUT_MS);
    return {
      signal: controller.signal, cancel,
      complete(next: () => BodyMaterial | null) {
        if (controller.signal.aborted) return;
        material = next;
        settle();
      }
    };
  }

  const requestMaterial = (body?: string) => initiallyOff && body ? { requestBody: body.slice(0, BODY_LIMIT), requestBodyTruncated: body.length > BODY_LIMIT } : {};
  return {
    fetch(response: Response, method: string, url: string, at: number, mocked: boolean, requestBody?: string): void {
      const mimeType = response.headers.get("content-type") ?? "";
      if (response.type === "opaque" || response.type === "opaqueredirect" || !response.body || !wantsBody("Fetch", mimeType)) return;
      const entry = track({}, at, BODY_READ_LIMIT);
      if (!entry) return;
      // 首屏响应可能早于状态回包；待确认时允许有界 clone，避免丢失已被页面消费的正文。
      // 每个预留 512 KiB，合计 4 MiB（最多 8 个 fetch），与 XHR 合计最多 128 项、等五秒。
      // 立即有界读取，不能只留未读的 tee：页面读原响应会让它持续缓冲。只暂存最多 32K 字符，
      // 确认录制后才上报；关闭 / 超时取消并释放。已确认关闭的页面在 track 处返回，零采集 clone。
      try {
        void readResponseBody(response.clone(), entry.signal).then((result) => {
          if (result) entry.complete(() => ({ method, url, at, status: response.status, type: "Fetch", mimeType, ...result, mocked, ...requestMaterial(requestBody) }));
          else entry.cancel();
        });
      } catch {
        entry.cancel();
        // 已被页面消费或无法克隆时跳过材料，页面仍拿原响应。
      }
    },
    xhr(xhr: XMLHttpRequest, method: string, url: string, at: number, mocked: () => boolean, requestBody?: string): void {
      const cleanup = () => { xhr.removeEventListener("loadend", loadend); };
      const entry = track(xhr, at, 0, cleanup);
      if (!entry) return;
      // XHR 已由浏览器持有响应；待确认只保留引用和监听，不提前复制正文、不延迟原 send。
      const loadend = () => entry.complete(() => {
        if (!xhr.status || !["", "text", "json"].includes(xhr.responseType)) return null;
        const mimeType = xhr.getResponseHeader("content-type") ?? "";
        if (!wantsBody("XHR", mimeType)) return null;
        const body = xhr.responseType === "json" ? JSON.stringify(xhr.response) : xhr.responseText;
        return { method, url, at, status: xhr.status, type: "XHR", mimeType, body: body.slice(0, BODY_LIMIT), truncated: body.length > BODY_LIMIT, mocked: mocked(), ...requestMaterial(requestBody) };
      });
      xhr.addEventListener("loadend", loadend, { once: true });
    }
  };
}

export type BodyTap = ReturnType<typeof createBodyTap>;
