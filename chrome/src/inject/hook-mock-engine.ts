import { matchMockInterface, type CompiledInterface } from "../shared/mock-compile.ts";
import { delayVariant, needsUpstream, resolveVariant } from "../shared/mock-execute.ts";
import { MOCK_ACK, MOCK_HIT, scriptKey, type HookHit, type MockEnginePayload } from "../shared/mock-hook-wire.ts";
import { createMockScriptRequest, type MockScriptInput, type MockScriptOutput } from "../shared/mock-script.ts";

export interface EngineRequest { method: string; url: string; headers: Record<string, string>; body: string }
export function createHookEngine(script: (id: string, input: MockScriptInput) => Promise<MockScriptOutput | null>) {
  let entries: CompiledInterface[] = [];
  let addresses: CompiledInterface[] = [];
  let enabled = true;
  const pending = new Map<string, () => void>();
  document.addEventListener(MOCK_ACK, event => {
    const id = (event as CustomEvent).detail;
    if (typeof id === "string") pending.get(id)?.();
  });

  async function report(entry: CompiledInterface, request: EngineRequest, returned: boolean, patchMiss: boolean) {
    const hit: HookHit = { setId: entry.setId, interfaceId: entry.interfaceId, variantId: entry.variant.id,
      method: request.method, url: request.url, body: request.body.slice(0, 32768), returned, patchMiss };
    const id = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36);
    // 后台把新流程状态发回来，再把本轮响应交给页面；断开的桥不能无限挂住请求。
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); pending.delete(id); resolve(); };
      const timer = setTimeout(finish, 500);
      pending.set(id, finish);
      document.dispatchEvent(new CustomEvent(MOCK_HIT, { detail: JSON.stringify({ id, hit }) }));
    });
  }

  async function execute(entry: CompiledInterface, request: EngineRequest, real: () => Promise<Response>) {
    const v = entry.variant;
    await delayVariant(v);
    if (v.fail) {
      await report(entry, request, false, false);
      throw new TypeError("Failed to fetch");
    }
    let original: Response | undefined;
    try { if (needsUpstream(v)) original = await real(); }
    catch (error) { await report(entry, request, false, v.patch !== undefined); throw error; }
    const upstream = original ? {
      status: original.status, headers: Object.fromEntries(original.headers), text: () => original!.clone().text(),
    } : null;
    const result = await resolveVariant(v, upstream, response =>
      script(scriptKey(entry), { request: createMockScriptRequest(request), response }));
    const output = result.output ?? result.metadata;
    let response = original;
    if (output) {
      response = new Response([204, 205, 304].includes(output.status) || request.method === "HEAD" ? null : result.output ? result.output.body : original!.body, {
        status: output.status, headers: output.headers,
      });
      Object.defineProperty(response, "url", { value: original?.url || request.url });
      Object.defineProperty(response, "redirected", { value: original?.redirected ?? false });
    }
    await report(entry, request, true, result.patchMiss);
    return { response: response!, mocked: !!output };
  }
  return {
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
