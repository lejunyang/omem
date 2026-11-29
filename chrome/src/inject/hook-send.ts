import type { GatePermit, HookGate } from "./hook-gate.ts";

/** fetch 与异步 XHR 的真实发送共用入口；批准覆盖原地址，浏览器内的跳转不能复用许可。 */
export async function sendHookRequest(nativeFetch: typeof fetch, input: RequestInfo | URL, init: RequestInit | undefined,
  method: string, permit?: GatePermit, scope?: ReturnType<HookGate["scope"]>): Promise<Response> {
  await permit?.sending();
  scope?.assert();
  permit?.assert();
  const write = !!permit && /^(POST|PUT|PATCH|DELETE)$/.test(method);
  const response = await nativeFetch.call(window, input, write ? { ...init, redirect: "manual" } : init);
  if (write && (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400))) {
    throw new Error("写请求发生重定向，新地址需要单独判定，请求已停下");
  }
  return response;
}
