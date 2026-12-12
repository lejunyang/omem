import { requestId } from "./request-id.ts";
import { gateForm, submitGateForm } from "./gate-form.ts";
import { createHandshakeDiagnostic } from "./gate-diagnostics.ts";
import { GATE_FAILURE, GATE_COMPLETE, GATE_OBSERVED, GATE_REPLY, GATE_REQUEST, GATE_SENDING, GATE_SEND_REPLY, GATE_STATE, GATE_HANDSHAKE, GATE_HANDSHAKE_TIMEOUT, inactiveGate, type HookGateState } from "../../shared/bridge/bridge-hook.ts";
import type { BridgeRequest } from "../../shared/bridge/bridge-protocol.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import { blobFacts, describeFile, formDataSummary } from "../../shared/actuator/upload-summary.ts";
import { needsBridgeJudge } from "../../shared/bridge/bridge-state.ts";

export interface GatePermit { assert(): void; sending(): Promise<void>; release(error?: unknown): void }
export type HookGate = ReturnType<typeof createHookGate>;
/** 无任务直接返回 undefined，不发事件、不读请求体、不建立等待。 */
export function createHookGate(mode: "bridge" | "observer" = "bridge") {
  let bridgeRequired = mode === "bridge";
  let state = inactiveGate();
  const diagnostic = createHandshakeDiagnostic();
  const permits = new Set<{ epoch: string; revoke(): void }>();
  const readyWaiters = new Set<(error?: unknown) => void>();
  const pending = new Map<string, { epoch: string; done(ok: boolean, error?: string, quiet?: boolean): void }>();
  // 离开的文档可能进 BFCache；恢复旧页面也不能继续使用离开前尚未发送的许可。
  window.addEventListener("pagehide", () => {
    state = { ...state, active: false, documentId: undefined };
    for (const wait of readyWaiters) wait(new Error("原文档已离开，请求未发送"));
    for (const permit of permits) permit.revoke();
    for (const wait of pending.values()) wait.done(false, "原文档已离开，请求未发送");
  });
  document.addEventListener(GATE_STATE, event => {
    const raw = (event as CustomEvent).detail;
    if (typeof raw !== "string" || raw.length > 100_000) return;
    try {
      const next = JSON.parse(raw) as HookGateState;
      if (typeof next.active !== "boolean" || !Array.isArray(next.sites) || !next.watch || !Array.isArray(next.watch.watch) ||
        (next.documentId !== undefined && (typeof next.documentId !== "string" || next.documentId.length > 128))) return;
      const changedDocument = next.documentId !== state.documentId;
      state = next;
      if (next.documentId) bridgeRequired = true;
      if (next.documentId) for (const done of readyWaiters) done();
      for (const permit of permits) if (changedDocument || !next.active || permit.epoch !== next.epoch) permit.revoke();
      for (const wait of pending.values()) if (changedDocument || !next.active || wait.epoch !== next.epoch) wait.done(false, "任务已停止，请求未发送");
    } catch { /* 畸形页面事件不会启动任何动作。 */ }
  });
  const reply = (event: Event) => {
    const raw = (event as CustomEvent).detail;
    if (typeof raw !== "string" || raw.length > 4000) return;
    try {
      const v = JSON.parse(raw);
      if (typeof v.id === "string" && typeof v.ok === "boolean") pending.get(v.id)?.done(v.ok, typeof v.error === "string" ? v.error : undefined, v.quiet === true);
    } catch { /* 回复也是页面可见的 JSON，不执行其中的内容。 */ }
  };
  document.addEventListener(GATE_REPLY, reply);
  document.addEventListener(GATE_SEND_REPLY, reply);
  function active() { return state.active; }
  function initialized() { return !bridgeRequired || !!state.documentId; }
  /** 任务入口只收紧模式，DevTools 重新注入不能解除已有的握手要求。 */
  function requireBridge() { bridgeRequired = true; }
  /** 未握手的文档不能把默认 inactive 当成本人手动请求；读取仍沿用原流程。 */
  function ready(method: string, signal?: AbortSignal | null): Promise<void> | undefined {
    if (initialized() || !/^(POST|PUT|PATCH|DELETE)$/.test(method)) return;
    return new Promise((resolve, reject) => {
      const finish = (error?: unknown) => {
        clearTimeout(timer); readyWaiters.delete(done); signal?.removeEventListener("abort", stop);
        if (error) reject(error); else resolve();
      };
      const done = (error?: unknown) => finish(error); const stop = () => finish(signal!.reason);
      const timer = setTimeout(() => {
        diagnostic("timeout", GATE_HANDSHAKE_TIMEOUT);
        finish(new Error(GATE_HANDSHAKE_TIMEOUT));
      }, 7000);
      readyWaiters.add(done); signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
      else document.dispatchEvent(new Event(GATE_HANDSHAKE));
    });
  }
  /** 取正文、等待 Mock 时范围可能改变；无许可的旧请求同样不能借新任务发送。 */
  function scope() {
    const { active, epoch, documentId } = state;
    const requiresHandshake = bridgeRequired;
    return { assert() {
      if (requiresHandshake !== bridgeRequired || active !== state.active || epoch !== state.epoch || documentId !== state.documentId) throw new Error("页面或任务范围已变化，请求未发送");
    } };
  }
  function needed(method: string, url: string) {
    // 名单外的 GET / HEAD（第三方接口、CDN 上的数据）照常发：页面本来就会去取，助手只会点和填、不能让页面发任意请求；
    // 以前这里把名单外的读也送去判定，判定一拒绝就把整个任务停了。名单外的写仍送去判定，由后台拒掉、记一笔、不停任务。
    return active() && needsBridgeJudge(method, url, state.watch);
  }
  function before(request: BridgeRequest, signal?: AbortSignal | null): Promise<GatePermit> | undefined {
    if (!needed(request.method, request.url)) return;
    if (Date.now() >= state.expiresAt) return Promise.reject(new Error("浏览器任务已超时，请求未发送"));
    const id = requestId(); const epoch = state.epoch; const expiresAt = state.expiresAt;
    // 批准只属于这次任务；Mock 的延迟不能把它变成脱离任务的发送许可。
    let revoked = false;
    let released = false;
    const held = { epoch, revoke() { revoked = true; } };
    permits.add(held);
    const permit: GatePermit = {
      assert() {
        signal?.throwIfAborted();
        if (revoked || !state.active || state.epoch !== epoch) throw new Error("任务已停止，请求未发送");
        if (Date.now() >= Math.min(expiresAt, state.expiresAt)) throw new Error("浏览器任务已超时，请求未发送");
        if (!matchesAnyHost(state.sites, request.url)) throw new Error("请求不在允许的站点名单里，未发送");
      },
      async sending() {
        permit.assert();
        // 先登记实际发送入口再调用原生网络，避免 webRequest 抢在页面消息前到达。
        await new Promise<void>((resolve, reject) => {
          const done = (ok: boolean, error?: string) => {
            clearTimeout(timer); pending.delete(id); signal?.removeEventListener("abort", stop);
            if (ok) resolve(); else reject(new Error(error ?? "发送入口未确认，请求未发送"));
          };
          const stop = () => done(false, "写请求已取消，未发送");
          const timer = setTimeout(() => done(false, "发送入口确认超时，请求未发送"), Math.max(0, Math.min(7000, expiresAt - Date.now())));
          pending.set(id, { epoch, done }); signal?.addEventListener("abort", stop, { once: true });
          if (signal?.aborted) return stop();
          document.dispatchEvent(new CustomEvent(GATE_SENDING, { detail: JSON.stringify({ id, epoch }) }));
        });
        permit.assert();
      },
      release(error) {
        if (released) return;
        released = true; permits.delete(held);
        document.dispatchEvent(new CustomEvent(GATE_COMPLETE, { detail: JSON.stringify({ id, epoch, ok: error === undefined,
          ...(error !== undefined && { error: (error instanceof Error ? error.message : String(error)).slice(0, 2000) }) }) }));
      },
    };
    return new Promise((resolve, reject) => {
      const done = (ok: boolean, error?: string, quiet = false) => {
        clearTimeout(timer); pending.delete(id); signal?.removeEventListener("abort", stop);
        try {
          // quiet：后台拒掉了这一笔但不算任务失败（名单外的写），页面照常收到失败，只是不再报回去把任务停掉。
          if (!ok) throw Object.assign(new Error(error ?? "写请求已停止，未发送"), quiet ? { omemQuiet: true } : {});
          permit.assert(); resolve(permit);
        } catch (error) { permit.release(error); reject(error); }
      };
      const stop = () => done(false, "写请求已取消，未发送");
      const timer = setTimeout(() => done(false, "等不到 omem 判定，请求未发送"), Math.max(0, state.expiresAt - Date.now()));
      pending.set(id, { epoch, done });
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) return stop();
      document.dispatchEvent(new CustomEvent(GATE_REQUEST, { detail: JSON.stringify({ ...request, id, epoch }) }));
    });
  }
  function observed(method: string, url: string, status: number, at: number) {
    if (!active()) return;
    document.dispatchEvent(new CustomEvent(GATE_OBSERVED, { detail: JSON.stringify({ method, url, status, at }) }));
  }
  function failure(error: unknown) {
    if (!state.active || (error as { omemQuiet?: boolean } | null)?.omemQuiet) return;
    document.dispatchEvent(new CustomEvent(GATE_FAILURE, { detail: JSON.stringify({ epoch: state.epoch,
      error: `写请求失败，请求未完成：${error instanceof Error ? error.message : String(error)}`.slice(0, 2000) }) }));
  }
  /** url 只给 beacon：后台记进结果的 blocked，说清被挡的是发往哪里的上报。 */
  const unsupported = (reason: "form" | "beacon" | "sync-xhr", url?: string) =>
    document.dispatchEvent(new CustomEvent("omem:gate-unsupported", { detail: url === undefined ? reason : JSON.stringify({ reason, url: url.slice(0, 2048) }) }));
  /** 后台在网络层兜着（CDP 开着）：挂不住的请求交给原生发送，由 Fetch 请求阶段判定。页面能伪造这个状态，和钩子的其余部分一样只防正常页面（设计文档「页面可信度」）。 */
  const network = () => state.active && state.cdp === true;
  return { active, initialized, requireBridge, ready, scope, needed, before, observed, unsupported, failure, network };
}

/** 有界地取得 JSON / 表单文本；文件和二进制标记为不完整，交给宿主按缺正文处理。 */
export async function gateBody(body: BodyInit | Document | null | undefined): Promise<{ body?: string; bodyTruncated?: boolean }> {
  if (body == null) return {};
  let text: string;
  if (typeof body === "string") text = body;
  else if (body instanceof URLSearchParams) text = body.toString();
  else if (body instanceof FormData) {
    // 上传：文件只写名字、大小、类型（upload-summary.ts），判定和待批准卡片看得到传了什么；摘要不是完整正文，标 truncated。
    const summary = formDataSummary(body);
    if (summary.files.length) return { body: summary.body.slice(0, 65536), bodyTruncated: true };
    text = summary.body;
  } else if (body instanceof Blob) return { body: describeFile(blobFacts(body)), bodyTruncated: true };
  else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return { body: `[二进制 ${body.byteLength} 字节]`, bodyTruncated: true };
  else return { bodyTruncated: true };
  return { body: text.slice(0, 65536), ...(text.length > 65536 && { bodyTruncated: true }) };
}

/** 程序直接 form.submit 不发 submit 事件，必须在 MAIN world 补同一个判定入口。 */
export function patchDirectSubmit(gate: HookGate) {
  const native = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () {
    const method = this.method.toUpperCase(); const url = this.action;
    if (!gate.initialized() && /^(POST|PUT|PATCH|DELETE)$/.test(method)) {
      const form = this;
      void gate.ready(method)!.then(() => HTMLFormElement.prototype.submit.call(form))
        .catch(error => { gate.failure(error); form.dispatchEvent(new CustomEvent("omem:request-denied", { bubbles: true, detail: String(error) })); });
      return;
    }
    if (!gate.needed(method, url)) return native.call(this);
    const form = this; const value = gateForm(form);
    // 带文件的表单可以等审批（文件留在输入框里，批准后照原样原生提交）；只有提交到别的窗口的还挡不住。
    if (value.target && value.target !== "_self") { gate.unsupported("form"); return; }
    void gate.before({ method, url, body: value.fields.slice(0, 65536), bodyTruncated: value.file || value.fields.length > 65536, contentType: value.contentType })!.then(permit => {
      try {
        permit?.assert();
        if (JSON.stringify(gateForm(form)) !== JSON.stringify(value)) throw new Error("审批期间表单已变化，请重新提交");
        submitGateForm(form, value, null, native);
      } catch (error) { permit?.release(error); throw error; }
      finally { permit?.release(); }
    }).catch(error => { gate.failure(error); form.dispatchEvent(new CustomEvent("omem:request-denied", { bubbles: true, detail: String(error) })); });
  };
  // beacon 无法挂起等待，任务内明确失败；本人手动使用时完全走原生。
  const beacon = navigator.sendBeacon.bind(navigator);
  navigator.sendBeacon = (url, data) => {
    if (gate.active() && !gate.network()) { gate.unsupported("beacon", String(url)); return false; }
    return beacon(url, data);
  };
}
