/** MAIN world：只由后台 executeScript 调用；不接受页面事件中的请求指令。 */
export interface PageFetchInput { url: string; method: string; headers?: Record<string, string>; body?: string; expiresAt: number; id: string }
export interface PageFetchResult { status: number; text: string; contentType: string; truncated?: boolean }
const target = globalThis as typeof globalThis & {
  __omemBrowserFetch?: (input: PageFetchInput) => Promise<PageFetchResult>;
  __omemBrowserFetchCancel?: (id: string) => void;
};
if (!target.__omemBrowserFetch) {
  const controllers = new Map<string, AbortController>();
  target.__omemBrowserFetchCancel = id => controllers.get(id)?.abort();
  target.__omemBrowserFetch = async input => {
    if (new URL(input.url).origin !== location.origin) throw new Error("browser_fetch 只允许同源请求");
    const controller = new AbortController(); controllers.set(input.id, controller);
    const timer = setTimeout(() => controller.abort(), Math.max(0, input.expiresAt - Date.now()));
    try {
      // 禁止自动跟随重定向，避免请求在另一主机上带出当前授权。
      const response = await fetch(input.url, { method: input.method, headers: input.headers, body: input.body, credentials: "same-origin", redirect: "error", signal: controller.signal });
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = []; let size = 0; let truncated = false;
      if (reader) while (true) {
        const { done, value } = await reader.read(); if (done) break;
        if (size + value.length > 400_000) { chunks.push(value.subarray(0, 400_000 - size)); size = 400_000; truncated = true; await reader.cancel(); break; }
        chunks.push(value); size += value.length;
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      return { status: response.status, text: new TextDecoder().decode(bytes), contentType: (response.headers.get("content-type") ?? "").slice(0, 256), truncated };
    } finally { clearTimeout(timer); controllers.delete(input.id); }
  };
}
