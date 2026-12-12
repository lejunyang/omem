/** 接管的异步 XHR 仍提供响应头、下载进度和 2 → 3 → 4 状态；上传和 XML 专有语义在任务入口拒绝。 */
export async function readXhrResponse(xhr: XMLHttpRequest, response: Response, signal: AbortSignal) {
  const define = (key: string, get: () => unknown) => Object.defineProperty(xhr, key, { configurable: true, get });
  const headers = [...response.headers];
  Object.defineProperty(xhr, "getAllResponseHeaders", { configurable: true, value: () => headers.map(([k, v]) => `${k}: ${v}\r\n`).join("") });
  Object.defineProperty(xhr, "getResponseHeader", { configurable: true, value: (name: string) => response.headers.get(name) });
  define("status", () => response.status); define("statusText", () => response.statusText); define("responseURL", () => response.url);
  let text = "";
  define("responseText", () => {
    if (xhr.responseType !== "" && xhr.responseType !== "text") throw new DOMException("responseText 只适用于文本响应", "InvalidStateError");
    return text;
  });
  define("response", () => xhr.responseType === "" || xhr.responseType === "text" ? text : null);
  const state = (value: number) => {
    define("readyState", () => value); xhr.dispatchEvent(new Event("readystatechange")); signal.throwIfAborted();
  };
  state(2);
  const mime = response.headers.get("content-type") ?? "";
  const charset = /charset\s*=\s*["']?([^\s;"']+)/i.exec(mime)?.[1] ?? "utf-8";
  const decoder = new TextDecoder(charset);
  const chunks: Uint8Array[] = []; let length = 0;
  const total = Number(response.headers.get("content-length")) || 0;
  const reader = response.body?.getReader();
  try {
    while (reader) {
      const { done, value } = await reader.read(); signal.throwIfAborted();
      if (done) break;
      chunks.push(value); length += value.byteLength;
      text += decoder.decode(value, { stream: true });
      state(3);
      xhr.dispatchEvent(new ProgressEvent("progress", { loaded: length, total, lengthComputable: total > 0 }));
      signal.throwIfAborted();
    }
    text += decoder.decode();
  } finally { reader?.releaseLock(); }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { text, bytes: bytes.buffer };
}
