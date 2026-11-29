import { matchMockInterface, type CompiledInterface } from "../shared/mock-compile.ts";
import { delayVariant, needsUpstream, resolveVariant } from "../shared/mock-execute.ts";
import { MOCK_ACK, MOCK_HIT, scriptKey, type HookHit, type MockEnginePayload } from "../shared/mock-hook-wire.ts";
import { createMockScriptRequest, type MockScriptInput, type MockScriptOutput } from "../shared/mock-script.ts";

export interface EngineRequest { method: string; url: string; headers: Record<string, string>; body: string }
/** 请求取消就结束对响应处理的等待；仍在进行的正文读取或沙箱回包不能交付给页面。 */
async function waitForResponse<T>(signal: AbortSignal | null | undefined, prepare: () => Promise<T>): Promise<T> {
  if (!signal) return prepare();
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([cancelled, prepare()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export function createHookEngine(script: (id: string, input: MockScriptInput, signal?: AbortSignal | null) => Promise<MockScriptOutput | null>) {
  let entries: CompiledInterface[] = [];
  let addresses: CompiledInterface[] = [];
  let enabled = true;
  const pending = new Map<string, { finish: () => void; done: Promise<void> }>();
  document.addEventListener(MOCK_ACK, event => {
    const id = (event as CustomEvent).detail;
    if (typeof id === "string") pending.get(id)?.finish();
  });

  function report(entry: CompiledInterface, request: EngineRequest, returned: boolean, patchMiss: boolean) {
    const hit: HookHit = { setId: entry.setId, interfaceId: entry.interfaceId, variantId: entry.variant.id,
      method: request.method, url: request.url, body: request.body.slice(0, 32768), returned, patchMiss };
    const id = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36);
    // 页面已能收到响应才报告成功。随后发出的请求等这次流转同步完，再取变体。
    let acknowledge!: () => void;
    const done = new Promise<void>(resolve => { acknowledge = resolve; });
    const finish = () => { clearTimeout(timer); pending.delete(id); acknowledge(); };
    const timer = setTimeout(finish, 500);
    pending.set(id, { finish, done });
    document.dispatchEvent(new CustomEvent(MOCK_HIT, { detail: JSON.stringify({ id, hit }) }));
  }

  async function execute(entry: CompiledInterface, request: EngineRequest, real: () => Promise<Response>, signal?: AbortSignal | null) {
    const v = entry.variant;
    await delayVariant(v, signal);
    signal?.throwIfAborted();
    if (v.fail) throw new TypeError("Failed to fetch");
    const original = needsUpstream(v) ? await real() : undefined;
    const upstream = original ? {
      status: original.status, headers: Object.fromEntries(original.headers), text: () => original!.clone().text(),
    } : null;
    const result = await waitForResponse(signal, () => resolveVariant(v, upstream, response =>
      script(scriptKey(entry), { request: createMockScriptRequest(request), response }, signal)));
    const output = result.output ?? result.metadata;
    let response = original;
    if (output) {
      response = new Response([204, 205, 304].includes(output.status) || request.method === "HEAD" ? null : result.output ? result.output.body : original!.body, {
        status: output.status, headers: output.headers,
      });
      Object.defineProperty(response, "url", { value: original?.url || request.url });
      Object.defineProperty(response, "redirected", { value: original?.redirected ?? false });
    }
    return { response: response!, mocked: !!output, patchMiss: result.patchMiss };
  }
  return {
    report,
    waitForReports: () => Promise.all(Array.from(pending.values(), hit => hit.done)),
    update(payload: MockEnginePayload) {
      entries = payload.enabled && !payload.cdp ? payload.entries : [];
      addresses = entries.map(e => ({ ...e, match: { ...e.match, body: undefined, operationName: undefined } }));
      enabled = payload.enabled && !payload.cdp;
    },
    mayMatch: (method: string, url: string) => !!matchMockInterface(addresses, { method, url }),
    active: () => entries.length > 0,
    legacyEnabled: () => enabled,
    match: (r: EngineRequest) => matchMockInterface(entries, r), execute,
  };
}
export type HookEngine = ReturnType<typeof createHookEngine>;
