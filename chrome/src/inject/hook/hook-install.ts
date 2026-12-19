// 页面钩子：在页面 MAIN world 里改写 fetch / XMLHttpRequest。
// 不用 CDP 时由它记录请求发起时的调用栈（面板的 Initiator）、按 Mock 规则改写响应，录制时采集页面实际看到的响应体。
// 两种注入方式：已授权站点由内容脚本在 document_start 注入；否则由 DevTools 面板 eval 注入（较晚，最早的几个请求赶不上）。
// 构建为独立 IIFE（scripts/build-inject.mjs），不能依赖扩展页面的模块闭包。
import { createHookGate, gateBody, patchDirectSubmit, type HookGate, type GatePermit } from "./hook-gate.ts";
import { patchXhr } from "./hook-xhr.ts";
import { sendHookRequest } from "./hook-send.ts";
import { absoluteUrl, type Remember, type Candidates } from "./hook-request.ts";
import { createHookEngine, type HookEngine } from "./hook-mock-engine.ts";
import { MOCK_SAMPLE, MOCK_SAMPLING } from "../../shared/mock/mock-hook-wire.ts";
import { createBodyTap, type BodyTap } from "./hook-bodies.ts";
import { DIAGNOSTIC_BODY } from "../../shared/diagnostics/diagnostic-messages.ts";
import { bodyPreview, redactUrl } from "../../shared/diagnostics/diagnostic-network.ts";
import { type MockScriptInput, type MockScriptOutput, normalizeMockScriptResult } from "../../shared/mock/mock-script.ts";
import type { RequestInitiator } from "../../shared/network/network.ts";
import {
  HOOK_EVENT_MOCKED,
  HOOK_EVENT_READY,
  HOOK_EVENT_RULES,
  HOOK_EVENT_SCRIPT,
  HOOK_EVENT_SCRIPT_RESULT,
  type HookRulesPayload,
  hookRequestKey,
  initiatorFromStack,
  PAGE_HOOK_GLOBAL,
  type PageHookApi,
  parseV8Stack
} from "../../shared/network/page-hook-protocol.ts";

type ScriptReply = { ok: boolean; result?: MockScriptOutput; error?: string };

const HOOK_VERSION = 1;
const RULES_WAIT_MS = 300;
const MAX_REMEMBERED = 400;

export function installPageHook(mode: "bridge" | "observer"): void {
  const target = window as unknown as Record<string, unknown>;
  // 面板只能补记录功能；授权后补注入任务入口时必须先升级为等待真实文档握手。
  if (target[PAGE_HOOK_GLOBAL]) {
    if (mode === "bridge") (target[PAGE_HOOK_GLOBAL] as PageHookApi).requireBridge();
    document.dispatchEvent(new CustomEvent(HOOK_EVENT_READY));
    return;
  }

  let rulesReady = false;
  let resolveRules: () => void = () => undefined;
  const rulesArrived = new Promise<void>((resolve) => (resolveRules = resolve));
  const initiators = new Map<string, RequestInitiator>();
  const mocked = new Set<string>();
  const pendingScripts = new Map<string, (reply: ScriptReply) => void>();

  function setRules(json: string): void {
    try {
      const payload = JSON.parse(json) as HookRulesPayload;
      if (payload.engine) engine.update(payload.engine);
      rulesReady = true;
      resolveRules();
    } catch {
      // 规则格式不对时保持原状态，不影响页面请求。
    }
  }

  const api: PageHookApi = {
    version: HOOK_VERSION,
    setRules,
    requireBridge: () => gate.requireBridge(),
    initiator: (key) => initiators.get(key) ?? null,
    mocked: (key) => mocked.has(key)
  };
  Object.defineProperty(target, PAGE_HOOK_GLOBAL, { value: api, configurable: false, enumerable: false });

  document.addEventListener(HOOK_EVENT_RULES, (event) => {
    const detail = (event as CustomEvent).detail;
    if (typeof detail === "string") setRules(detail);
  });
  document.addEventListener(HOOK_EVENT_SCRIPT_RESULT, (event) => {
    const detail = (event as CustomEvent).detail;
    if (typeof detail !== "string") return;
    try {
      const result = JSON.parse(detail) as ScriptReply & { id: string };
      pendingScripts.get(result.id)?.(result);
    } catch {
      // 忽略格式不对的回包。
    }
  });

  function remember(method: string, url: string): void {
    // 去掉扩展自己的帧：内容脚本注入时是 chrome-extension://，面板 eval 注入时没有 URL（已被解析器跳过）。
    const frames = parseV8Stack(new Error().stack).filter((frame) => !frame.url.startsWith("chrome-extension://"));
    if (!frames.length) return;
    const key = hookRequestKey(method, url);
    initiators.delete(key);
    initiators.set(key, initiatorFromStack(frames));
    if (initiators.size > MAX_REMEMBERED) initiators.delete(initiators.keys().next().value as string);
  }

  /** 等 Mock 集的配置送到（最多 300 ms）和上一次命中报告完。 */
  async function candidatesFor(_url: string): Promise<void> {
    if (!rulesReady) {
      // 规则还没送到时最多等 300 ms，超时放行，不能卡住页面。
      await Promise.race([rulesArrived, new Promise((resolve) => setTimeout(resolve, RULES_WAIT_MS))]);
    }
    await engine.waitForReports();
  }

  async function invokeScript(ruleId: string, input: MockScriptInput, signal?: AbortSignal | null): Promise<MockScriptOutput | null> {
    signal?.throwIfAborted();
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const reply = await new Promise<ScriptReply | null>(resolve => {
      // 取消后移除这个 id，沙箱稍后完成也不会唤醒已结束的请求。
      const finish = (reply: ScriptReply | null) => {
        clearTimeout(timer);
        pendingScripts.delete(id);
        signal?.removeEventListener("abort", stop);
        resolve(reply);
      };
      const stop = () => finish(null);
      const timer = setTimeout(stop, 10_000);
      pendingScripts.set(id, finish);
      signal?.addEventListener("abort", stop, { once: true });
      document.dispatchEvent(new CustomEvent(HOOK_EVENT_SCRIPT, { detail: JSON.stringify({ id, ruleId, input }) }));
    });
    return reply?.ok ? normalizeMockScriptResult(reply.result, input.response) : null;
  }

  function markMocked(method: string, url: string): void {
    const key = hookRequestKey(method, url);
    mocked.delete(key);
    mocked.add(key);
    if (mocked.size > MAX_REMEMBERED) mocked.delete(mocked.values().next().value!);
    document.dispatchEvent(new CustomEvent(HOOK_EVENT_MOCKED, { detail: JSON.stringify({ method, url }) }));
  }

  const gate = createHookGate(mode);
  patchDirectSubmit(gate);
  const engine = createHookEngine(invokeScript);
  // 只给已授权站点的桥送材料，DevTools 补装的观察钩子不采集。页面事件里不放原始请求或凭据。
  const record = createBodyTap(undefined, undefined, false, mode === "bridge" ? (data) => {
    const { body, truncated } = bodyPreview(data.body, data.truncated);
    if (!body && !truncated) return;
    const payload = { sessionId: "diagnostic", at: data.at, method: data.method, url: redactUrl(data.url),
      status: data.status, type: data.type, mimeType: data.mimeType.split(";")[0], mocked: false,
      body, truncated };
    document.dispatchEvent(new CustomEvent(DIAGNOSTIC_BODY, { detail: JSON.stringify(payload) }));
  } : undefined);
  const sample = createBodyTap(MOCK_SAMPLING, MOCK_SAMPLE, true);
  const tap: BodyTap = {
    fetch(...args) { gate.observed(args[1], args[2], args[0].status, args[3]); record.fetch(...args); sample.fetch(...args); },
    xhr(...args) { if (gate.active()) args[0].addEventListener("loadend", () => gate.observed(args[1], args[2], args[0].status, args[3]), { once: true }); record.xhr(...args); sample.xhr(...args); },
  };
  const nativeFetch = window.fetch.bind(window);
  patchFetch(remember, candidatesFor, tap, engine, markMocked, gate);
  patchXhr(remember, candidatesFor, tap, engine, markMocked, nativeFetch, gate);
  document.dispatchEvent(new CustomEvent(HOOK_EVENT_READY));
}

function patchFetch(remember: Remember, candidatesFor: Candidates, tap: BodyTap, engine: HookEngine, mark: Remember, gate: HookGate): void {
  const originalFetch = window.fetch;
  if (typeof originalFetch !== "function") return;
  const patched = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const isRequest = typeof Request !== "undefined" && input instanceof Request;
    const method = (init?.method ?? (isRequest ? (input as Request).method : "GET")).toUpperCase();
    const url = absoluteUrl(isRequest ? (input as Request).url : (input as string | URL));
    const signal = init?.signal === undefined && isRequest ? input.signal : init?.signal;
    let permit: GatePermit | undefined;
    try {
      signal?.throwIfAborted();
      const at = Date.now();
      await gate.ready(method, signal);
      const scope = /^(POST|PUT|PATCH|DELETE)$/.test(method) || gate.needed(method, url) ? gate.scope() : undefined;
      // 先问再取 Mock 候选；没有任务时不读取 body，也不多等一次异步判定。
      if (gate.needed(method, url)) {
        let body = await gateBody(init?.body);
        if (isRequest && init?.body === undefined && input.body) {
          const reader = input.clone().body!.getReader();
          const decoder = new TextDecoder(); let text = ""; let truncated = false;
          try {
            while (true) {
              const chunk = await reader.read(); if (chunk.done) break;
              text += decoder.decode(chunk.value, { stream: true });
              if (text.length > 65536) { truncated = true; break; }
            }
          } finally { void reader.cancel().catch(() => undefined); }
          body = { body: text.slice(0, 65536), bodyTruncated: truncated };
        }
        scope?.assert();
        permit = await gate.before({ method, url, ...body, contentType: new Headers(init?.headers ?? (isRequest ? input.headers : undefined)).get("content-type") ?? undefined }, signal);
      }
      remember(method, url);
      await candidatesFor(url);
      scope?.assert();
      permit?.assert();
      const real = () => sendHookRequest(originalFetch, input, init, method, permit, scope);
      if (engine.mayMatch(method, url)) {
        const request = { method, url, headers: Object.fromEntries(new Headers(init?.headers ?? (isRequest ? input.headers : undefined))),
          body: typeof init?.body === "string" ? init.body : isRequest && input.body && !init?.body ? await input.clone().text() : "" };
        permit?.assert();
        const entry = engine.match(request);
        if (entry) {
          try {
            const { response, mocked, patchMiss } = await engine.execute(entry, request, real, signal);
            signal?.throwIfAborted();
            if (mocked) mark(method, url);
            tap.fetch(response, method, url, at, mocked, request.body);
            engine.report(entry, request, true, patchMiss);
            return response;
          } catch (error) {
            engine.report(entry, request, false, !signal?.aborted && entry.variant.patch !== undefined);
            throw error;
          }
        }
      }
      const response = await real();
      tap.fetch(response, method, url, at, false, typeof init?.body === "string" ? init.body : undefined);
      return response;
    } catch (error) { if (!permit) gate.failure(error); permit?.release(error); throw error; }
    finally { permit?.release(); }
  };
  // 保留 fetch.toString() 等探测的观感，避免个别站点检测到被改写后降级。
  Object.defineProperty(patched, "name", { value: "fetch" });
  window.fetch = patched as typeof window.fetch;
}
