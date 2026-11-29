import { gateForm, submitGateForm } from "./gate-form.ts";
import { GATE_OBSERVED, GATE_REPLY, GATE_REQUEST, GATE_STATE, GATE_SYNC, inactiveGate, parseGateObservation, parseGateRequest, type HookGateState } from "../shared/bridge-hook.ts";
import { matchesAnyHost } from "../shared/host-patterns.ts";
import { needsBridgeJudge } from "../shared/bridge-state.ts";

/** 页面事件只申请判定本页的一次请求。任务与运行编号始终由后台按 sender 绑定。 */
export function installGateBridge() {
  let state = inactiveGate();
  let generation = 0;
  const push = () => document.dispatchEvent(new CustomEvent(GATE_STATE, { detail: JSON.stringify(state) }));
  async function sync() {
    const turn = ++generation;
    const response = await chrome.runtime.sendMessage({ type: "omem-bridge:hook-state" });
    if (turn !== generation) return;
    state = response?.state ?? inactiveGate(); push();
    if (state.active) await chrome.runtime.sendMessage({ type: "omem-bridge:hook-ready", epoch: state.epoch });
  }
  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type !== GATE_SYNC) return;
    void sync().then(() => reply({ ok: true }), error => reply({ ok: false, error: String(error) }));
    return true;
  });
  document.addEventListener("omem:hook-ready", () => { push(); });
  document.addEventListener("omem:gate-unsupported", event => {
    const reason = (event as CustomEvent).detail;
    if (state.active && ["form", "beacon", "sync-xhr", "redirect"].includes(reason)) void chrome.runtime.sendMessage({ type: "omem-bridge:unsupported", reason });
  });
  document.addEventListener(GATE_REQUEST, event => {
    const raw = (event as CustomEvent).detail;
    const request = parseGateRequest(raw);
    if (!request) return;
    const respond = (ok: boolean, error?: string) => document.dispatchEvent(new CustomEvent(GATE_REPLY, { detail: JSON.stringify({ id: request.id, ok, error }) }));
    if (!state.active || request.epoch !== state.epoch) { respond(false, "任务已结束，请求未发送"); return; }
    void chrome.runtime.sendMessage({ type: "omem-bridge:judge", raw }).then(response => respond(response?.ok === true, response?.error), error => respond(false, String(error)));
  });
  document.addEventListener(GATE_OBSERVED, event => {
    const raw = (event as CustomEvent).detail;
    if (state.active && parseGateObservation(raw)) void chrome.runtime.sendMessage({ type: "omem-bridge:observed", raw }).catch(() => undefined);
  });
  // 挂在 window 的冒泡阶段：页面框架已经 preventDefault 的表单由它自己的 fetch / XHR 判定。
  window.addEventListener("submit", event => {
    if (!state.active || event.defaultPrevented || !(event.target instanceof HTMLFormElement)) return;
    const form = event.target;
    const submitter = (event as SubmitEvent).submitter as HTMLButtonElement | HTMLInputElement | null;
    const value = gateForm(form, submitter);
    if (matchesAnyHost(state.sites, value.url) && !needsBridgeJudge(value.method, value.url, state.watch)) return;
    event.preventDefault();
    if (value.file || (value.target && value.target !== "_self")) {
      void chrome.runtime.sendMessage({ type: "omem-bridge:unsupported", reason: "form" });
      form.dispatchEvent(new CustomEvent("omem:request-denied", { bubbles: true, detail: "需要开启 CDP 增强：文件或跨标签页表单无法安全等待审批" }));
      return;
    }
    const epoch = state.epoch;
    const raw = JSON.stringify({ id: crypto.randomUUID(), epoch, method: value.method, url: value.url, body: value.fields.slice(0, 65536), bodyTruncated: value.fields.length > 65536, contentType: value.contentType });
    void chrome.runtime.sendMessage({ type: "omem-bridge:judge", raw }).then(response => {
      if (!response?.ok) throw new Error(response?.error ?? "请求未获批准");
      if (!state.active || state.epoch !== epoch || JSON.stringify(gateForm(form, submitter)) !== JSON.stringify(value)) throw new Error("审批期间表单或任务已变化，请重新提交");
      submitGateForm(form, value, submitter, HTMLFormElement.prototype.submit);
    }).catch(error => form.dispatchEvent(new CustomEvent("omem:request-denied", { bubbles: true, detail: String(error) })));
  });
  void sync().catch(() => { /* 未领取任务的页面不受通道断线影响。 */ });
}
