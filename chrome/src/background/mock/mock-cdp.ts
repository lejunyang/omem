import { matchMockInterface, type CompiledInterface } from "../../shared/mock/mock-compile.ts";
import { delayVariant, needsUpstream, resolveVariant } from "../../shared/mock/mock-execute.ts";
import type { HookHit } from "../../shared/mock/mock-hook-wire.ts";
import { createMockScriptRequest, type MockScriptInput, type MockScriptOutput } from "../../shared/mock/mock-script.ts";
import { createTabOperationQueue } from "../tab-operation-queue.ts";

interface Paused {
  requestId: string; resourceType?: string; responseStatusCode?: number; responseErrorReason?: string;
  responseHeaders?: { name: string; value: string }[];
  request: { method: string; url: string; headers?: Record<string, string>; postData?: string };
}
type Send = <T = unknown>(method: string, params: Record<string, unknown>) => Promise<T>;
export function mockFetchPatterns(requests: boolean) {
  return { patterns: (requests ? ["Request", "Response"] : ["Response"]).map(requestStage => ({ urlPattern: "*", requestStage })) };
}

export function createCdpMock(deps: {
  entries(tab: number): CompiledInterface[];
  hit(tab: number, e: CompiledInterface, hit: HookHit): Promise<void>;
  script(script: string, input: MockScriptInput): Promise<MockScriptOutput>;
  record(tab: number, e: Paused, result: MockScriptOutput): Promise<void>;
  decode(b: { body?: string; base64Encoded?: boolean }): string;
  encode(s: string): string;
}) {
  // 真实请求在等待响应时，用户可能已经切换场景。仍以它出发时的变体处理响应。
  // 浏览器收到响应就能立即发下一条请求。匹配要等前次交付和流程更新，延迟与读取上游仍并发。
  const delivery = createTabOperationQueue();
  const pending = new Map<number, Map<string, CompiledInterface>>();
  return {
    clear(tab: number) { pending.delete(tab); },
    async paused(tab: number, event: Paused, session: string | undefined, send: Send): Promise<boolean> {
      const { requestId, request } = event;
      const key = (session ?? "") + "/" + requestId;
      const stageResponse = event.responseStatusCode !== undefined || event.responseErrorReason !== undefined;
      const input = { ...request, body: request.postData };
      const entry = stageResponse ? pending.get(tab)?.get(key) : await delivery(tab, async () => matchMockInterface(deps.entries(tab), input));
      if (!entry) return false;
      if (stageResponse) pending.get(tab)!.delete(key);
      const v = entry.variant;
      const resume = () => send("Fetch.continueRequest", { requestId });
      const hit = (returned: boolean, patchMiss = false) => deps.hit(tab, entry, {
        setId: entry.setId, interfaceId: entry.interfaceId, variantId: v.id, returned, patchMiss,
        method: request.method, url: request.url, body: request.postData?.slice(0, 32768) ?? "",
      });
      try {
        if (!stageResponse && needsUpstream(v)) {
          const list = pending.get(tab) ?? new Map();
          pending.set(tab, list);
          list.set(key, entry);
          await send("Fetch.continueRequest", { requestId, interceptResponse: true });
          return true;
        }
        await delayVariant(v);
        if (v.fail) {
          await send("Fetch.failRequest", { requestId, errorReason: "InternetDisconnected" });
          await hit(false);
          return true;
        }
        if (event.responseErrorReason) { await resume(); await hit(false, v.patch !== undefined); return true; }
        const upstream = stageResponse ? {
          status: event.responseStatusCode!, headers: Object.fromEntries((event.responseHeaders ?? []).map(h => [h.name, h.value])),
          text: async () => deps.decode(await send("Fetch.getResponseBody", { requestId })),
        } : null;
        const result = await resolveVariant(v, upstream, response => deps.script(v.script!, { request: createMockScriptRequest(input), response }));
        await delivery(tab, async () => {
          const { metadata, output } = result;
          if (metadata) {
            await send("Fetch.continueResponse", { requestId, responseCode: metadata.status,
              responseHeaders: Object.entries(metadata.headers).map(([name, value]) => ({ name, value })) });
          } else if (output) {
            const noBody = request.method === "HEAD" || [204, 205, 304].includes(output.status);
            await send("Fetch.fulfillRequest", { requestId, responseCode: output.status,
              responseHeaders: Object.entries(output.headers).map(([name, value]) => ({ name, value })),
              body: noBody ? "" : deps.encode(output.body) });
          } else await resume();
          // 页面在延迟期间可能取消请求，只有浏览器接受交付后才推进流程。
          await hit(true, result.patchMiss);
        });
        if (result.output) await deps.record(tab, event, result.output).catch(() => undefined);
      } catch {
        pending.get(tab)?.delete(key);
        await hit(false);
        await resume().catch(() => undefined);
      }
      return true;
    },
  };
}
