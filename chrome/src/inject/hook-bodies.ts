import { HOOK_EVENT_BODY, HOOK_EVENT_RECORDING, type HookBodyPayload, type HookRecordingState } from "../shared/page-hook-protocol.ts";
import { BODY_LIMIT, wantsBody } from "../shared/recording.ts";

export const BODY_READ_LIMIT = 512 * 1024;
export const BODY_READ_TIMEOUT_MS = 5000;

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

/** 与现有 fetch/XHR 包装共用，停止或换一次录制时取消所有在读的克隆。 */
export function createBodyTap() {
  let sessionId: string | null = null;
  let controller = new AbortController();
  document.addEventListener(HOOK_EVENT_RECORDING, (event) => {
    const json = (event as CustomEvent).detail;
    if (typeof json !== "string" || json.length > 200) return;
    try {
      const state = JSON.parse(json) as HookRecordingState;
      if (typeof state.tapBodies !== "boolean" || !(state.sessionId === null || (typeof state.sessionId === "string" && state.sessionId.length <= 100))) return;
      const next = state.tapBodies ? state.sessionId : null;
      if (next === sessionId) return;
      controller.abort();
      controller = new AbortController();
      sessionId = next;
    } catch {
      // 页面能伪造开关；后台仍按发送标签页和录制 ID 核验，只收录制材料。
    }
  });

  function emit(payload: Omit<HookBodyPayload, "sessionId">, id: string): void {
    if (id !== sessionId) return;
    document.dispatchEvent(new CustomEvent(HOOK_EVENT_BODY, { detail: JSON.stringify({ ...payload, sessionId: id }) }));
  }

  return {
    fetch(response: Response, method: string, url: string, at: number, mocked: boolean): void {
      const mimeType = response.headers.get("content-type") ?? "";
      if (!sessionId || response.type === "opaque" || response.type === "opaqueredirect" || !response.body || !wantsBody("Fetch", mimeType)) return;
      const id = sessionId;
      // 只在录制时 clone；异步 reader 不进页面 fetch 的返回链，不改变原响应的读取和取消。
      try {
        const signal = controller.signal;
        void readResponseBody(response.clone(), signal).then((result) => {
          // reader 刚读完、发送回调还没运行时也可能停止再接着录，沿用这次读取的 signal 区分。
          if (result && !signal.aborted) emit({ method, url, at, status: response.status, type: "Fetch", mimeType, ...result, mocked }, id);
        });
      } catch {
        // 已被页面消费或无法克隆时跳过材料，页面仍拿原响应。
      }
    },
    xhr(xhr: XMLHttpRequest, method: string, url: string, at: number, mocked: () => boolean): void {
      const id = sessionId;
      if (!id) return;
      xhr.addEventListener("loadend", () => {
        if (id !== sessionId || !xhr.status || !["", "text", "json"].includes(xhr.responseType)) return;
        const mimeType = xhr.getResponseHeader("content-type") ?? "";
        if (!wantsBody("XHR", mimeType)) return;
        const body = xhr.responseType === "json" ? JSON.stringify(xhr.response) : xhr.responseText;
        emit({ method, url, at, status: xhr.status, type: "XHR", mimeType, body: body.slice(0, BODY_LIMIT), truncated: body.length > BODY_LIMIT, mocked: mocked() }, id);
      }, { once: true, signal: controller.signal });
    }
  };
}

export type BodyTap = ReturnType<typeof createBodyTap>;
