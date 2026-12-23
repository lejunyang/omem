import { redactedBodyPaths } from "../../shared/bridge/bridge-redaction.ts";
import { redactBody } from "../../shared/recording/recording.ts";
import { requestId } from "./request-id.ts";
import { gateForm, submitGateForm } from "./gate-form.ts";
import { createHandshakeDiagnostic } from "./gate-diagnostics.ts";
import { GATE_FAILURE, GATE_COMPLETE, GATE_OBSERVED, GATE_REPLY, GATE_REQUEST, GATE_SENDING, GATE_SEND_REPLY, GATE_STATE, GATE_SYNC, GATE_HANDSHAKE, GATE_HANDSHAKE_TIMEOUT, inactiveGate, parseGateFailure, parseGateCompletion, parseGateObservation, parseGateRequest, parseGateSending, type HandshakeStage, type HookGateState } from "../../shared/bridge/bridge-hook.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import { needsBridgeJudge } from "../../shared/bridge/bridge-state.ts";

/** 页面事件只申请判定本页的一次请求。任务与运行编号始终由后台按 sender 绑定。 */
export function installGateBridge() {
  let state = inactiveGate();
  let generation = 0;
  let synchronizing: Promise<void> | undefined;
  const diagnostic = createHandshakeDiagnostic();
  const push = () => document.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  /** 有界地等后台，失效的 worker 不会占着握手 Promise 让以后保存也无法重新查询。 */
  async function handshakeMessage(message: object) {
    let timer!: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        chrome.runtime.sendMessage(message),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(GATE_HANDSHAKE_TIMEOUT)), 7000); })
      ]);
    } finally { clearTimeout(timer); }
  }
  async function sync() {
    const turn = ++generation;
    let stage: HandshakeStage = "hook-state";
    try {
      const response = await handshakeMessage({ type: "omem-bridge:hook-state" });
      if (turn !== generation) return;
      if (!response?.ok) throw new Error(response?.error ?? "后台没有返回握手状态，请到扩展管理页重新加载 omem 扩展，再刷新页面");
      const next: HookGateState = response.state;
      // 只有后台按实际 documentId 确认的文档才能解除启动闸并下发可发送状态。
      stage = "document";
      if (!next?.documentId) throw new Error("扩展没有确认当前页面，请刷新页面后再试");
      if (next.active) {
        stage = "hook-ready";
        const ready = await handshakeMessage({ type: "omem-bridge:hook-ready", epoch: next.epoch, documentId: next.documentId });
        if (!ready?.ok) throw new Error(ready?.error ?? "助手任务的页面确认失败，请刷新页面后再试");
      }
      if (turn !== generation) return;
      state = next; push();
    } catch (error) {
      if (turn === generation) diagnostic(stage, error);
      throw error;
    }
  }
  /** 首次唤醒失败后，下一笔写请求重新问后台；并发请求共用一次握手，不把默认 inactive 当作无任务。 */
  function requestSync() {
    if (!synchronizing) {
      const pending = sync().finally(() => { if (synchronizing === pending) synchronizing = undefined; });
      synchronizing = pending;
    }
    return synchronizing;
  }
  document.addEventListener(GATE_HANDSHAKE, () => { void requestSync().catch(() => undefined); });
  // BFCache 沿用同一份脚本；离开后清掉文档确认，恢复时必须重新问后台，旧回包不能复活旧任务。
  window.addEventListener("pagehide", () => { ++generation; synchronizing = undefined; state = inactiveGate(); });
  window.addEventListener("pageshow", event => {
    if ((event as PageTransitionEvent).persisted) void requestSync().catch(() => undefined);
  });
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type !== GATE_SYNC) return;
    void sync().then(() => reply({ ok: true }), error => reply({ ok: false, error: String(error) }));
    return true;
  });
  document.addEventListener("omem:hook-ready", () => { push(); });
  document.addEventListener("omem:gate-unsupported", event => {
    const detail = (event as CustomEvent).detail;
    // 旧形状是原因字符串；beacon 带上目标地址时是 {reason,url} 的 JSON。都是页面可见的材料，只拣这两个字段。
    let reason: unknown = detail; let url: string | undefined;
    if (typeof detail === "string" && detail.startsWith("{") && detail.length < 4096) {
      try { const v = JSON.parse(detail); reason = v.reason; if (typeof v.url === "string") url = v.url.slice(0, 2048); } catch { return; }
    }
    if (state.active && typeof reason === "string" && ["form", "beacon", "sync-xhr"].includes(reason)) void chrome.runtime.sendMessage({ type: "omem-bridge:unsupported", reason, ...(url && { url }) });
  });
  document.addEventListener(GATE_REQUEST, event => {
    const raw = (event as CustomEvent).detail;
    const request = parseGateRequest(raw);
    if (!request) return;
    const respond = (ok: boolean, error?: string, quiet = false) => document.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id: request.id, ok, error, ...(quiet && { quiet }) }) }));
    if (!state.active || request.epoch !== state.epoch) { respond(false, "任务已结束，请求未发送"); return; }
    // URL 在扩展内保留用于关联原生网络，离开扩展前由后台遮盖；正文在隔离桥就移除密钥。
    void chrome.runtime.sendMessage({ type: "omem-bridge:judge", raw: JSON.stringify({ ...request, body: redactBody(request.body), redactedBodyPaths: redactedBodyPaths(redactBody(request.body), request.body) }), completion: true }).then(response => respond(response?.ok === true, response?.error, response?.quiet === true), error => respond(false, String(error)));
  });
  function failure(error: unknown) {
    if (state.active) void chrome.runtime.sendMessage({ type: "omem-bridge:request-failed",
      raw: JSON.stringify({ epoch: state.epoch, error: String(error).slice(0, 2000) }) }).catch(() => undefined);
  }
  document.addEventListener(GATE_FAILURE, event => {
    const value = parseGateFailure((event as CustomEvent).detail);
    if (state.active && value?.epoch === state.epoch) failure(value.error);
  });
  document.addEventListener(GATE_COMPLETE, event => {
    const raw = (event as CustomEvent).detail;
    if (parseGateCompletion(raw)) void chrome.runtime.sendMessage({ type: "omem-bridge:request-complete", raw }).catch(() => undefined);
  });
  document.addEventListener(GATE_SENDING, event => {
    const raw = (event as CustomEvent).detail; const value = parseGateSending(raw);
    if (!value) return;
    const respond = (ok: boolean, error?: string) => document.dispatchEvent(new CustomEvent(GATE_SEND_REPLY, { detail: JSON.stringify({ id: value.id, ok, error }) }));
    void chrome.runtime.sendMessage({ type: "omem-bridge:request-sending", raw }).then(response => respond(response?.ok === true, response?.error), error => respond(false, String(error)));
  });
  document.addEventListener(GATE_OBSERVED, event => {
    const raw = (event as CustomEvent).detail;
    if (state.active && parseGateObservation(raw)) void chrome.runtime.sendMessage({ type: "omem-bridge:observed", raw }).catch(() => undefined);
  });
  /** 已拦下的表单只恢复原生提交，不再派一次 submit 给页面框架。 */
  async function sendForm(form: HTMLFormElement, submitter: HTMLButtonElement | HTMLInputElement | null, value: ReturnType<typeof gateForm>) {
    const scope = state.documentId ? state : undefined;
    if (!state.documentId) await requestSync();
    if (scope && (scope.active !== state.active || scope.epoch !== state.epoch || scope.documentId !== state.documentId)) throw new Error("页面或任务范围已变化，请求未发送");
    if (!state.documentId) throw new Error("页面握手失败，请求未发送");
    if (JSON.stringify(gateForm(form, submitter)) !== JSON.stringify(value)) throw new Error("等待期间表单已变化，请重新提交");
    if (!state.active || (matchesAnyHost(state.sites, value.url) && !needsBridgeJudge(value.method, value.url, state.watch))) {
      submitGateForm(form, value, submitter, HTMLFormElement.prototype.submit); return;
    }
    // 带文件的表单照样等审批：文件留在输入框里，批准后原生提交；判定看到的是字段加文件摘要（名字、大小、类型）。
    if (value.target && value.target !== "_self") {
      void chrome.runtime.sendMessage({ type: "omem-bridge:unsupported", reason: "form" });
      throw new Error("需要开启 CDP 增强：提交到别的窗口的表单无法安全等待审批");
    }
    const { epoch, documentId, expiresAt } = state;
    const raw = JSON.stringify({ id: requestId(), epoch, method: value.method, url: value.url, body: redactBody(value.fields.slice(0, 65536)), bodyTruncated: value.file || value.fields.length > 65536, contentType: value.contentType });
    const response = await chrome.runtime.sendMessage({ type: "omem-bridge:judge", raw });
    if (!response?.ok) throw new Error(response?.error ?? "请求未获批准");
    if (!state.active || state.epoch !== epoch || state.documentId !== documentId || Date.now() >= expiresAt || JSON.stringify(gateForm(form, submitter)) !== JSON.stringify(value)) throw new Error("审批期间表单或任务已变化，请重新提交");
    submitGateForm(form, value, submitter, HTMLFormElement.prototype.submit);
  }
  // 冒泡时框架已 preventDefault 的表单仍交给它自己的 fetch / XHR。
  window.addEventListener("submit", event => {
    if (event.defaultPrevented || !(event.target instanceof HTMLFormElement)) return;
    const form = event.target;
    const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | HTMLInputElement | null;
    const value = gateForm(form, submitter);
    if (state.documentId && (!state.active || (matchesAnyHost(state.sites, value.url) && !needsBridgeJudge(value.method, value.url, state.watch)))) return;
    if (!state.documentId && !/^(POST|PUT|PATCH|DELETE)$/.test(value.method)) return;
    event.preventDefault();
    void sendForm(form, submitter, value).catch(error => { failure(error); form.dispatchEvent(new CustomEvent("omem:request-denied", { bubbles: true, detail: String(error) })); });
  });
  void requestSync().catch(() => { /* 失败已写入诊断，未初始化的写请求由各入口明确拒绝。 */ });
}
