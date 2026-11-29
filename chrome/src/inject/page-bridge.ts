import { installGateBridge } from "./gate-bridge.ts";
// 页面桥：ISOLATED world 内容脚本，和页面钩子成对注册（只在已授权站点）。
// 读 storage 里的 Mock 规则交给钩子；规则变了重发；把「JS 修改响应」和「已 Mock」转给后台。
import { MOCK_ACK, MOCK_ENGINE_SYNC, MOCK_HIT, MOCK_SAMPLE, MOCK_SAMPLING, parseHit, parseScriptRequest, type MockEnginePayload } from "../shared/mock-hook-wire.ts";
import { readProjectRuntime, reproductionParam } from "../shared/mock-session.ts";
import { createMockScriptRequest } from "../shared/mock-script.ts";
import { CDP_MODE_STORAGE_KEY } from "../shared/cdp-mode.ts";
import { getStorageItems } from "../shared/extension-storage.ts";
import { normalizeMockGroups, normalizeMockRules, MOCK_GROUP_STORAGE_KEY, MOCK_RULE_STORAGE_KEY } from "../shared/mock-rules";
import {
  HOOK_EVENT_BODY,
  HOOK_EVENT_RECORDING,
  HOOK_RECORDING_SYNC,
  parseHookBody, parseSampleBody,
  type HookRecordingState,
  HOOK_EVENT_MOCKED,
  HOOK_EVENT_READY,
  HOOK_EVENT_RULES,
  HOOK_EVENT_SCRIPT,
  HOOK_EVENT_SCRIPT_RESULT,
  type HookRulesPayload
} from "../shared/page-hook-protocol";

installBridge();

function installBridge(): void {
  const target = window as unknown as Record<string, unknown>;
  // 录制开始会给已打开页面补注入；ISOLATED world 内去重，避免重复转发一份正文。
  if (target.__omemPageBridge) return;
  target.__omemPageBridge = true;
  installGateBridge();
  let payload: string | null = null;
  let query = 0;
  let engine: MockEnginePayload | undefined;
  let revision = 0;
  const mainFrame = window === window.top;
  function updateEngine(next?: MockEnginePayload) {
    if (!next) return;
    engine = next;
    const state = { tapBodies: next.sampling, sessionId: next.sampling ? "sample" : null, since: next.sampling ? 0 : null };
    document.dispatchEvent(new CustomEvent(MOCK_SAMPLING, { detail: JSON.stringify(state) }));
    push();
  }

  async function loadEngine() {
    const stamp = ++revision;
    const response = await chrome.runtime.sendMessage({ type: "omem-mock:hook-engine" }).catch(() => null);
    if (stamp === revision) updateEngine(response?.engine ?? { entries: [], cdp: false, enabled: true, sampling: false });
  }
  if (mainFrame) {
    const url = new URL(location.href);
    if (url.searchParams.has(reproductionParam)) {
      // 由后台从浏览器给出的 sender.url 取组合。这里仅移除地址参数，不向页面交出连接或集合。
      const applying = chrome.runtime.sendMessage({ type: "omem-mock:open-link" });
      url.searchParams.delete(reproductionParam);
      history.replaceState(history.state, "", url.href);
      void applying.then(() => loadEngine()).catch(() => undefined);
    }
    document.addEventListener("mock-control:ready", event => {
      const json = (event as CustomEvent).detail;
      if (readProjectRuntime(json)) void chrome.runtime.sendMessage({ type: "omem-mock:project-runtime", json }).catch(() => undefined);
    });
    document.dispatchEvent(new CustomEvent("mock-control:hello"));
  }

  document.addEventListener(MOCK_SAMPLE, event => {
    const json = (event as CustomEvent).detail;
    if (engine?.sampling && parseSampleBody(json)) void chrome.runtime.sendMessage({ type: "omem-mock:sample-body", json }).catch(() => undefined);
  });
  document.addEventListener(MOCK_HIT, event => {
    const raw = (event as CustomEvent).detail;
    const report = parseHit(raw);
    if (!report) return;
    void chrome.runtime.sendMessage({ type: "omem-mock:hook-hit", raw }).then(response => {
      if (response?.engine) updateEngine(response.engine);
    }).catch(() => undefined).finally(() => document.dispatchEvent(new CustomEvent(MOCK_ACK, { detail: report.id })));
  });

  async function syncRecording(): Promise<void> {
    const current = ++query;
    const state = await chrome.runtime.sendMessage({ type: "omem-record:hook-state" }).catch(() => ({ tapBodies: false, sessionId: null }));
    // 较早的查询晚回来时不覆盖停止 / 开始之后的新状态。
    if (current !== query) return;
    const next: HookRecordingState = { tapBodies: state?.tapBodies === true, sessionId: typeof state?.sessionId === "string" ? state.sessionId : null, since: Number.isFinite(state?.since) ? state.since : null };
    document.dispatchEvent(new CustomEvent(HOOK_EVENT_RECORDING, { detail: JSON.stringify(next) }));
  }

  chrome.runtime.onMessage.addListener((message, _sender, reply) => {
    if (message?.type === MOCK_ENGINE_SYNC) {
      void loadEngine().then(() => reply({ ok: true }));
      return true;
    }
    if (message?.type !== HOOK_RECORDING_SYNC) return;
    void syncRecording().then(() => reply({ ok: true }));
    return true;
  });

  document.addEventListener(HOOK_EVENT_BODY, (event) => {
    const json = (event as CustomEvent).detail;
    // 页面事件是可伪造的材料：只转固定形状、限长的正文，后台再次核验；不执行其他动作。
    if (!parseHookBody(json)) return;
    void chrome.runtime.sendMessage({ type: "omem-record:hook-body", json }).catch(() => undefined);
  });

  async function loadRules(): Promise<void> {
    const items = await getStorageItems(chrome.storage.local, [MOCK_RULE_STORAGE_KEY, MOCK_GROUP_STORAGE_KEY]);
    const groups = normalizeMockGroups(items[MOCK_GROUP_STORAGE_KEY]);
    const enabledGroups = new Set(groups.filter((group) => group.enabled).map((group) => group.id));
    const rules = normalizeMockRules(items[MOCK_RULE_STORAGE_KEY]).filter((rule) => rule.enabled && enabledGroups.has(rule.groupId));
    const next: HookRulesPayload = { rules, groups, scriptBridge: true };
    payload = JSON.stringify(next);
    push();
  }

  function push(): void {
    if (payload) document.dispatchEvent(new CustomEvent(HOOK_EVENT_RULES, { detail: JSON.stringify({ ...JSON.parse(payload), engine }) }));
  }

  // 两段脚本都在 document_start，但先后不保证：钩子先到时它发 ready，桥收到后补发规则。
  document.addEventListener(HOOK_EVENT_READY, () => { push(); void syncRecording(); });

  document.addEventListener(HOOK_EVENT_MOCKED, (event) => {
    const detail = (event as CustomEvent).detail;
    if (typeof detail !== "string" || detail.length > 9000) return;
    try {
      const { method, url } = JSON.parse(detail) as { method: string; url: string };
      if (typeof method !== "string" || method.length > 32 || typeof url !== "string" || url.length > 8192) return;
      void chrome.runtime.sendMessage({ type: "omem-mock:hook-mocked", method, url }).catch(() => undefined);
    } catch {
      // 忽略页面伪造的坏数据。
    }
  });

  document.addEventListener(HOOK_EVENT_SCRIPT, (event) => {
    const detail = (event as CustomEvent).detail;
    const request = parseScriptRequest(detail);
    if (!request) return;
    request.input.request = createMockScriptRequest(request.input.request);
    const reply = (body: unknown) => document.dispatchEvent(new CustomEvent(HOOK_EVENT_SCRIPT_RESULT, { detail: JSON.stringify(body) }));
    // 只转发规则 id：脚本内容由后台从 storage 读取，页面不能借这条路在沙箱里跑任意代码。
    chrome.runtime
      .sendMessage({ type: "omem-mock:hook-run-script", ruleId: request.ruleId, input: request.input })
      .then((response: { ok?: boolean; result?: unknown; error?: string } | undefined) =>
        reply({ id: request.id, ok: Boolean(response?.ok), result: response?.result, error: response?.error })
      )
      .catch((error: unknown) => reply({ id: request.id, ok: false, error: String(error) }));
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && CDP_MODE_STORAGE_KEY in changes) void syncRecording();
    if (area === "local" && (MOCK_RULE_STORAGE_KEY in changes || MOCK_GROUP_STORAGE_KEY in changes)) void loadRules();
  });

  void loadEngine().finally(loadRules);
  void syncRecording();
}
