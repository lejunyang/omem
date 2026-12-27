// 录制：页面里的记录脚本。ISOLATED world 内容脚本，由后台在被录的标签页里按需注入（每次页面加载完再注一次，幂等）。
// 只看本人的操作（点击、填写、提交、按 Enter），把元素的名字、角色、路径、所在区块发给后台；不改页面。
// 「指出元素」时画一个暖色的高亮框，本人点一下就记下那个元素（这一下不传给页面），Esc 取消。
// 只在顶层页面里记：iframe 里的操作不记（后台注入时没有 allFrames）。
// 录制中页面上还有右下角的控制条（计时、步数、加标记、停止）和视口四周一圈细红框（设计稿 overlay-record），
// 都用 overlay-kit.ts 画；管理页「其他」可以分别关掉（shared/recording/record-overlay.ts）。它们不进步骤截图（后台截图前发
// omem-record:capture 让这里藏起来），点在上面的也不记成本人的操作（isOverlayNode）。步骤序号气泡不画：会挡页面，还会被截进图里。
import { brandSvg } from "../shared/brand";
import { clipText, cssPath, type ElementLike } from "../shared/pick/element-context";
import { DEFAULT_RECORD_OVERLAY, formatElapsed, normalizeRecordOverlay, type RecordOverlaySettings } from "../shared/recording/record-overlay";
import { isSensitiveField, type StepAction, VALUE_LIMIT } from "../shared/recording/recording";
import { recordingLimitHint } from "../shared/recording/recording-segments";
import { RECORD_CAPTURE_MESSAGE, RECORD_PAGE_STATE_MESSAGE, type RecordPageState } from "../shared/recording/recording-messages";
import { SIDEPANEL_OPEN_MESSAGE } from "../shared/sidepanel";
import { nearestHeading } from "./actuator/dom-context";
import { createOverlay, esc, follow, icon, isOverlayNode, isTrustedClick, type Overlay, place } from "./overlay/overlay-kit";
import { inflate, placeCallout } from "./overlay/overlay-place";
import { RECORD_OVERLAY_CSS } from "./overlay/recorder-style";

interface RecorderApi {
  start(): void;
  stop(): void;
  point(): void;
}

declare global {
  interface Window {
    __omemRecorder?: RecorderApi;
  }
}

if (!window.__omemRecorder) window.__omemRecorder = createRecorder();

const CLICKABLE = 'button,a,input,select,textarea,summary,label,[role="button"],[role="tab"],[role="link"],[role="menuitem"],[role="option"],[role="checkbox"],[role="radio"],[role="switch"],[role="treeitem"],[tabindex]';
const ROLE_BY_TAG: Record<string, string> = { BUTTON: "button", A: "link", TEXTAREA: "textbox", SELECT: "combobox", IMG: "img", SUMMARY: "button", DIALOG: "dialog", OUTPUT: "status" };
const TEXT_INPUT_TYPES = new Set(["", "text", "search", "email", "tel", "url", "number", "password", "date", "datetime-local", "month", "week", "time"]);

function roleOf(el: Element): string {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit;
  if (el.tagName === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return type === "checkbox" ? "checkbox" : type === "radio" ? "radio" : ["button", "submit", "reset"].includes(type) ? "button" : "textbox";
  }
  if ((el as HTMLElement).isContentEditable) return "textbox";
  return ROLE_BY_TAG[el.tagName] ?? el.tagName.toLowerCase();
}

/** 元素的名字，和 aad 的录制脚本取法相同：aria-label、关联的 label、title、placeholder；输入框用 id，其他用文字。 */
function labelOf(el: Element): string {
  const labelledBy = el.getAttribute("aria-labelledby");
  const byIds = labelledBy ? labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ") : "";
  const labels = "labels" in el ? Array.from((el as HTMLInputElement).labels ?? []).map((label) => label.innerText || label.textContent || "").join(" ") : "";
  const isField = ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
  const text = isField ? el.id || el.getAttribute("name") || "" : (el as HTMLElement).innerText || el.textContent || "";
  const value = el.getAttribute("aria-label") || byIds || labels || el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("alt") || (el.tagName === "INPUT" && ["button", "submit"].includes((el as HTMLInputElement).type) ? (el as HTMLInputElement).value : "") || text;
  return clipText(value, 120).value;
}

function isTextEntry(el: Element): boolean {
  if (el.tagName === "TEXTAREA" || (el as HTMLElement).isContentEditable) return true;
  return el.tagName === "INPUT" && TEXT_INPUT_TYPES.has((el as HTMLInputElement).type);
}

function sensitive(el: Element): boolean {
  const input = el as HTMLInputElement;
  return isSensitiveField({ type: input.type ?? null, autocomplete: el.getAttribute("autocomplete"), name: el.getAttribute("name"), id: el.id, label: labelOf(el), placeholder: el.getAttribute("placeholder") });
}

/** 发给后台的元素描述。 */
function describe(el: Element, kind: StepAction["kind"]): StepAction {
  return {
    kind,
    label: labelOf(el),
    role: roleOf(el),
    tag: (el as HTMLElement).isContentEditable ? "contenteditable" : el.tagName.toLowerCase(),
    type: (el as HTMLInputElement).type || undefined,
    selector: cssPath(el as unknown as ElementLike),
    heading: nearestHeading(el),
    text: clipText(el instanceof HTMLElement ? el.innerText : el.textContent ?? "", 160).value || undefined,
    url: location.href,
    title: document.title
  };
}

function fieldValue(el: Element): string {
  if (el.tagName === "SELECT") {
    const select = el as HTMLSelectElement;
    return Array.from(select.selectedOptions).map((option) => option.label || option.text).join("、");
  }
  if ((el as HTMLElement).isContentEditable) return (el as HTMLElement).innerText || el.textContent || "";
  return String((el as HTMLInputElement).value ?? "");
}

function send(event: StepAction): void {
  void chrome.runtime.sendMessage({ type: "omem-record:event", event: { ...event, at: Date.now() } }).catch(() => undefined);
}

function createRecorder(): RecorderApi {
  let active = false;
  let pointing = false;
  // 谁要指元素：侧边栏（指完把元素转给侧边栏，侧边栏写说明）还是页面上的控制条（指完在页面上弹一个小框写说明）
  let pointFrom: "side" | "page" = "side";
  // 打字时每个字都会触发 input：同一个输入框停下 700 毫秒或离开时才发一次（后台再把连续的合成一步）。
  const pendingInputs = new Map<Element, number>();
  let kit: Overlay | null = null;
  let settings: RecordOverlaySettings = { ...DEFAULT_RECORD_OVERLAY };
  let state: Omit<RecordPageState, "overlay"> = { recording: false, startedAt: null, steps: 0 };
  let clock = 0;
  let restoreTimer = 0;
  let restoreCapture: (() => void) | null = null;
  let stopFollow: (() => void) | null = null;

  const pathOf = (event: Event) => (event.composedPath?.()[0] as Element | undefined) ?? (event.target as Element | null);
  // 浮层的 Shadow DOM 是 open 的，composedPath 的第一个是浮层里面的节点：按整条路径上有没有 omem- 宿主来认。
  // 别的 omem 浮层（「选择」的工具条）也算：点它们不是本人在网页上的操作。
  const fromOverlay = (event: Event) => (event.composedPath?.() ?? [event.target]).some(isOverlayNode);
  const ours = (el: Element | null | undefined) => !!el && isOverlayNode(el);

  function flushInput(el: Element): void {
    const timer = pendingInputs.get(el);
    if (timer === undefined) return;
    clearTimeout(timer);
    pendingInputs.delete(el);
    const secret = sensitive(el);
    const value = fieldValue(el);
    send({ ...describe(el, "input"), text: undefined, value: secret ? null : value.slice(0, VALUE_LIMIT), protected: secret });
  }

  const flushAll = () => [...pendingInputs.keys()].forEach(flushInput);

  const onClick = (event: MouseEvent) => {
    const origin = pathOf(event);
    if (!active || pointing || !origin?.tagName || ours(origin) || fromOverlay(event)) return;
    const el = origin.closest?.(CLICKABLE) ?? origin;
    // 点进文本框只是为了打字，填写会单独记一步。
    if (isTextEntry(el)) return;
    flushAll();
    send(describe(el, "click"));
  };

  const onInput = (event: Event) => {
    const el = pathOf(event);
    if (!active || !el?.tagName || ours(el) || fromOverlay(event)) return;
    const field = el.closest?.("input,textarea,select,[contenteditable]") ?? el;
    if (!(["INPUT", "TEXTAREA", "SELECT"].includes(field.tagName) || (field as HTMLElement).isContentEditable)) return;
    // 勾选框、单选框的点击已经记了；选择框换了选项立刻记。
    if (field.tagName === "INPUT" && ["checkbox", "radio", "button", "submit", "reset"].includes((field as HTMLInputElement).type)) return;
    clearTimeout(pendingInputs.get(field));
    pendingInputs.set(field, window.setTimeout(() => flushInput(field), 700));
    if (event.type === "change") flushInput(field);
  };

  const onBlur = (event: FocusEvent) => {
    const el = pathOf(event);
    if (el && pendingInputs.has(el)) flushInput(el);
  };

  const onSubmit = (event: SubmitEvent) => {
    const form = event.target as HTMLFormElement | null;
    if (!active || !form?.tagName || fromOverlay(event)) return;
    flushAll();
    const action = describe(form, "submit");
    send({ ...action, label: form.getAttribute("aria-label") || form.getAttribute("name") || form.id || (event.submitter ? labelOf(event.submitter) : "") || action.heading, text: undefined });
  };

  const onKeydown = (event: KeyboardEvent) => {
    const el = pathOf(event);
    if (pointing && event.key === "Escape") {
      event.preventDefault();
      event.stopImmediatePropagation();
      endPoint(null);
      return;
    }
    if (!active || pointing || event.key !== "Enter" || event.isComposing || !el?.tagName || ours(el) || fromOverlay(event)) return;
    if (pendingInputs.has(el)) flushInput(el);
    send({ ...describe(el, "enter"), text: undefined });
  };

  // ---------- 浮层：控制条、红框、指元素的高亮、加标记的小框 ----------

  function ensureOverlay(): Overlay {
    if (kit) return kit;
    kit = createOverlay({
      name: "omem-record-root",
      css: RECORD_OVERLAY_CSS,
      html: `
      <div class="rec-frame" data-capture="hide" hidden></div>
      <div class="box warn point-box" data-capture="hide" hidden></div>
      <div class="hint-pill point-hint" data-capture="hide" hidden>点一下要标记的元素 · <kbd>Esc</kbd> 取消</div>
      <div class="card mark-pop" role="dialog" aria-label="加标记" data-capture="hide" hidden>
        <div class="row">${icon("flag")}<b class="grow">加标记</b><span class="small muted mark-step"></span></div>
        <input class="input" maxlength="2000" placeholder="这里看的是……" aria-label="标记的说明" />
        <div class="row"><span class="grow small muted mark-target"></span><button type="button" class="btn ghost xs" data-action="mark-cancel">取消</button><button type="button" class="btn primary xs" data-action="mark-save" disabled>记下</button></div>
      </div>
      <div class="card rec-toast" role="status" data-capture="hide" hidden></div>
      <div class="bar rec-bar" role="toolbar" aria-label="录制" data-capture="hide" hidden>
        <span class="card rec-limit" role="status" hidden></span>
        ${brandSvg(20)}
        <span class="dot live" aria-hidden="true"></span>
        <span class="mono strong rec-time" title="录了多久">00:00</span>
        <span class="small muted rec-steps">0 步</span>
        <span class="vsep"></span>
        <button type="button" class="btn" data-action="mark" title="在页面上指一个元素，写一句说明">${icon("flag")}加标记</button>
        <button type="button" class="btn primary" data-action="stop" title="停止录制，到侧边栏整理或保存">${icon("stop")}停止</button>
      </div>`
    });
    // 按钮只认本人真的点（网页脚本 dispatch 的点击不算）
    kit.layer.addEventListener("click", (event) => {
      const button = (event.target as Element).closest("button");
      if (!button || !isTrustedClick(event)) return;
      const action = button.dataset.action;
      if (action === "mark") startPoint("page");
      if (action === "stop") void stopFromPage();
      if (action === "mark-cancel") closeMark();
      if (action === "mark-save") void saveMark();
      if (action === "open-side") void chrome.runtime.sendMessage({ type: SIDEPANEL_OPEN_MESSAGE, view: "record" }).catch(() => undefined);
    });
    const input = kit.$<HTMLInputElement>(".mark-pop input");
    input.addEventListener("input", () => (kit!.$<HTMLButtonElement>('[data-action="mark-save"]').disabled = !input.value.trim()));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing && input.value.trim()) void saveMark();
      if (event.key === "Escape") closeMark();
    });
    return kit;
  }

  /** 控制条和红框跟着录制状态和设置走；计时每秒走一下（只在控制条显示时）。 */
  function renderChrome(): void {
    const live = active && state.recording;
    if (!live && !kit) return;
    const overlay = ensureOverlay();
    overlay.$<HTMLElement>(".rec-frame").hidden = !(live && settings.frame);
    const bar = overlay.$<HTMLElement>(".rec-bar");
    bar.hidden = !(live && settings.bar);
    overlay.$<HTMLElement>(".rec-steps").textContent = `${state.steps} 步`;
    const hint = overlay.$<HTMLElement>(".rec-limit");
    hint.textContent = recordingLimitHint(state.steps);
    hint.hidden = !hint.textContent;
    tick();
    if (live) overlay.mount();
    clearInterval(clock);
    if (!bar.hidden) clock = window.setInterval(tick, 1000);
  }

  function tick(): void {
    if (!kit || state.startedAt === null) return;
    kit.$<HTMLElement>(".rec-time").textContent = formatElapsed(Date.now() - state.startedAt);
  }

  async function refreshState(): Promise<void> {
    const response = (await chrome.runtime.sendMessage({ type: "omem-record:page-state" }).catch(() => null)) as (RecordPageState & { ok?: boolean }) | null;
    if (response?.ok) {
      state = { recording: response.recording, startedAt: response.startedAt, steps: response.steps };
      settings = normalizeRecordOverlay(response.overlay);
    }
    renderChrome();
  }

  async function stopFromPage(): Promise<void> {
    const response = (await chrome.runtime.sendMessage({ type: "omem-record:stop" }).catch(() => null)) as { ok?: boolean } | null;
    if (!response?.ok) return;
    state = { ...state, recording: false };
    renderChrome();
    showToast(`录制已停止 · ${state.steps} 步`, true);
  }

  let toastTimer = 0;
  function showToast(text: string, withLink: boolean): void {
    const toast = ensureOverlay().$<HTMLElement>(".rec-toast");
    toast.innerHTML = `<span>${esc(text)}</span>${withLink ? `<button type="button" class="btn ghost xs" data-action="open-side">去侧边栏整理</button>` : ""}`;
    toast.hidden = false;
    kit!.mount();
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toast.hidden = true), 5000);
  }

  // ---------- 指出元素（给标记用） ----------

  let pointedElement: Element | null = null;
  let pointedAction: StepAction | null = null;

  function startPoint(from: "side" | "page"): void {
    closeMark();
    const overlay = ensureOverlay();
    overlay.mount();
    pointing = true;
    pointFrom = from;
    overlay.$<HTMLElement>(".point-hint").hidden = false;
  }

  const onPointMove = (event: MouseEvent) => {
    const el = pathOf(event);
    if (!pointing || !kit || !el?.getBoundingClientRect || ours(el) || fromOverlay(event)) return;
    const box = kit.$<HTMLElement>(".point-box");
    box.hidden = false;
    place(box, inflate(el.getBoundingClientRect(), 2));
  };

  // 指的这一下不传给页面：按下、抬起、点击都在捕获阶段拦掉。点在浮层上的（控制条、提示）放过去。
  const swallow = (event: Event) => {
    if (!pointing || fromOverlay(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const onPointClick = (event: MouseEvent) => {
    if (!pointing || fromOverlay(event)) return;
    swallow(event);
    const el = pathOf(event);
    endPoint(el?.tagName && !ours(el) ? el : null);
  };

  function endPoint(target: Element | null): void {
    pointing = false;
    if (kit) {
      kit.$<HTMLElement>(".point-box").hidden = true;
      kit.$<HTMLElement>(".point-hint").hidden = true;
    }
    const element = target ? describe(target, "mark") : null;
    // 侧边栏发起的：把指到的元素转给侧边栏（它写说明、加标记）。页面上发起的：就地弹一个小框写说明。
    if (pointFrom === "side") {
      void chrome.runtime.sendMessage({ type: "omem-record:pointed", element }).catch(() => undefined);
      return;
    }
    if (target && element) openMark(target, element);
  }

  /** 加标记的小框（设计稿 overlay-record）：元素暖色框，下方一个小框写一句说明，「记下」交给后台 omem-record:mark。 */
  function openMark(target: Element, element: StepAction): void {
    const overlay = ensureOverlay();
    pointedElement = target;
    pointedAction = element;
    const pop = overlay.$<HTMLElement>(".mark-pop");
    const box = overlay.$<HTMLElement>(".point-box");
    const input = overlay.$<HTMLInputElement>(".mark-pop input");
    overlay.$<HTMLElement>(".mark-step").textContent = `第 ${state.steps + 1} 步`;
    overlay.$<HTMLElement>(".mark-target").textContent = `指着：${element.label || element.text || element.tag || "这个元素"}`;
    input.value = "";
    overlay.$<HTMLButtonElement>('[data-action="mark-save"]').disabled = true;
    pop.hidden = false;
    box.hidden = false;
    stopFollow?.();
    stopFollow = follow(target, (rect) => {
      box.hidden = pop.hidden || !rect;
      if (!rect) return;
      const framed = inflate(rect, 3);
      place(box, framed);
      const spot = placeCallout(framed, { width: pop.offsetWidth, height: pop.offsetHeight }, { width: innerWidth, height: innerHeight }, { align: "start" });
      place(pop, spot);
    });
    input.focus();
  }

  function closeMark(): void {
    stopFollow?.();
    stopFollow = null;
    pointedElement = null;
    pointedAction = null;
    if (!kit) return;
    kit.$<HTMLElement>(".mark-pop").hidden = true;
    kit.$<HTMLElement>(".point-box").hidden = true;
  }

  async function saveMark(): Promise<void> {
    if (!kit || !pointedAction) return;
    const note = kit.$<HTMLInputElement>(".mark-pop input").value.trim();
    if (!note) return;
    // 说明写好以后元素可能已经变了：用指的那一刻的描述（和侧边栏加标记一样）
    const element = pointedElement?.isConnected ? describe(pointedElement, "mark") : pointedAction;
    closeMark();
    const response = (await chrome.runtime.sendMessage({ type: "omem-record:mark", note, element }).catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!response?.ok) showToast(response?.error || "没能加上标记", false);
  }

  // ---------- 后台来的消息：状态变了、要截图了 ----------

  chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
    const type = (message as { type?: string } | null)?.type;
    if (type === RECORD_PAGE_STATE_MESSAGE) {
      const next = message as RecordPageState;
      state = { recording: next.recording, startedAt: next.startedAt, steps: next.steps };
      settings = normalizeRecordOverlay(next.overlay);
      renderChrome();
      return false;
    }
    if (type === RECORD_CAPTURE_MESSAGE) {
      const hidden = (message as { hidden?: boolean }).hidden === true;
      void setCaptureHidden(hidden).then(() => sendResponse({ ok: true }));
      return true;
    }
    return false;
  });

  /** 截图前藏、截完放回；放回的消息丢了也在 2 秒后自己放回，控制条不会一直不见。 */
  async function setCaptureHidden(hidden: boolean): Promise<void> {
    clearTimeout(restoreTimer);
    restoreCapture?.();
    restoreCapture = null;
    if (!hidden || !kit) return;
    restoreCapture = await kit.hideForCapture(false);
    restoreTimer = window.setTimeout(() => {
      restoreCapture?.();
      restoreCapture = null;
    }, 2000);
  }

  // 控制条、红框的开关跟着录制状态一起来（refreshState 和 RECORD_PAGE_STATE_MESSAGE）：storage.local 只对扩展自己的页面开放，
  // 这里读不到也收不到它的 onChanged；管理页改了开关，后台把状态重推一遍，照样立刻生效。

  const listeners: Array<[string, EventListener]> = [
    ["click", onPointClick as EventListener],
    ["mousedown", swallow],
    ["mouseup", swallow],
    ["pointerdown", swallow],
    ["pointerup", swallow],
    ["mousemove", onPointMove as EventListener],
    ["click", onClick as EventListener],
    ["input", onInput],
    ["change", onInput],
    ["focusout", onBlur as EventListener],
    ["submit", onSubmit as EventListener],
    ["keydown", onKeydown as EventListener]
  ];
  // 挂在 window 的捕获阶段：比页面自己挂在 document 上的监听先到，指出元素时能拦住那一下。
  for (const [name, handler] of listeners) window.addEventListener(name, handler, true);
  addEventListener("pagehide", flushAll);

  return {
    start() {
      active = true;
      void refreshState();
    },
    stop() {
      flushAll();
      active = false;
      if (pointing) endPoint(null);
      closeMark();
      clearInterval(clock);
      state = { ...state, recording: false };
      renderChrome();
    },
    point() {
      startPoint("side");
    }
  };
}
