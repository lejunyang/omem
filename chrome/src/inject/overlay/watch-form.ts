// 「选择」里的「观察这里」：选中一个元素（或框了一块、能落到一个元素上）以后，在页面上就地出一张小表单（不跳走）：
// 要观察的是什么（标签）、变成什么样叫我（一句话，必填）、多久看一次、页面没开着时怎么办。确认后交给后台建任务
// （omem-watch:create-here，后台按 sender.tab 取地址），页面上提示“已经开始观察 · 去侧边栏看”。
// 打开时先问后台一次（omem-watch:prepare）：没连 omem、站点没授权、满了 20 个、定位不到唯一的元素时直接说清楚并给出路；
// 文字太少、全是时间时提醒一句（判断用后台归一化以后的文字，watch-view.ts 的 watchWeakness）。
// 失效任务的「重新选一块」也走这里的 relocate：不出表单，选好直接换定位。
// 画在「选择」自己的浮层里（同一个 Shadow DOM），截图时整张藏（data-capture="hide"）。
import { elementContext } from "../actuator/dom-context";
import { esc, icon, isTrustedClick, type Overlay } from "./overlay-kit";
import type { WatchBlocked, WatchCreateInput, WatchPageResponse, WatchPrepare } from "../../shared/watch/watch-messages";
import type { WatchTask, WatchWhenClosed } from "../../shared/watch/watch-task";
import { WATCH_INTERVAL_PRESETS, watchIntervalLabel } from "../../shared/watch/watch-view";

const MIN_INTERVAL = 5;
const MAX_INTERVAL = 1440;
const EXAMPLES = ["出现状态是失败的行", "数量变成 0", "有新的一条"];

/** 每种建不了的原因：一句话和出路（按钮）。按钮的动作经后台做：内容脚本打不开管理页，也调不了 permissions.request。 */
const BLOCKED: Record<WatchBlocked, { text: string; action?: { label: string; message: { type: string; grant?: boolean } } }> = {
  offline: { text: "观察要连着 omem：变化由 omem 判断要不要通知你。先在管理页连上 omem。", action: { label: "打开管理页", message: { type: "omem-watch:open-admin" } } },
  no_permission: { text: "扩展还没有这个站点的权限，没法定时看这一页。在侧边栏里授权以后再点一次「观察这里」。", action: { label: "去侧边栏授权", message: { type: "omem-watch:open-side", grant: true } } },
  full: { text: "这个浏览器最多观察 20 块。先在侧边栏的「观察」里删掉不用的。", action: { label: "去侧边栏", message: { type: "omem-watch:open-side" } } },
  unstable: { text: "这一块在页面上找不到唯一的位置：换一个更具体的元素（比如一张卡片、一张表），再点「观察这里」。" }
};

export interface WatchFormHost {
  kit: Overlay;
  /** 页面右下角的提示（「选择」的 toast）；action 是提示上的按钮 */
  toast(text: string, ok: boolean, action?: { label: string; run(): void }): void;
  /** 表单关了（取消、建好了）：「选择」重画工具条、样式卡 */
  onClose(): void;
  /** 建好了：「选择」清掉这次的选中（和「记下」以后一样） */
  onDone(): void;
}

/** 元素的定位锚点：和「记下」时同一套（路径、属性、名字、所在标题），后台只取其中几样。 */
export function watchElement(target: Element): WatchCreateInput["element"] & { rawLength: number; suggested: string } {
  const context = elementContext(target);
  const text = target instanceof HTMLElement ? target.innerText : target.textContent ?? "";
  const name = context.name.trim();
  const suggested = (name && name.length <= 30 ? name : context.heading || name).replace(/\s+/g, " ").trim().slice(0, 60);
  return { path: context.path, attributes: context.attributes, name: context.name, heading: context.heading, rawLength: (text ?? "").replace(/\s+/g, "").length, suggested };
}

function send<T = WatchPageResponse>(message: unknown): Promise<T | undefined> {
  return chrome.runtime.sendMessage(message).catch(() => undefined) as Promise<T | undefined>;
}

export function createWatchForm(host: WatchFormHost) {
  const card = document.createElement("aside");
  card.className = "card watch-form";
  card.dataset.capture = "hide";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "观察这里");
  card.hidden = true;
  host.kit.layer.append(card);

  let target: Element | null = null;
  let element: ReturnType<typeof watchElement> | null = null;
  let prepare: WatchPrepare | null = null;
  let blocked: WatchBlocked | undefined;
  let interval: number | "custom" = 20;
  let custom = "";
  let whenClosed: WatchWhenClosed = "open_background";
  let label = "";
  let condition = "";
  let error = "";
  let busy = false;
  let seq = 0;

  card.addEventListener("click", (event) => {
    const button = (event.target as Element).closest("button");
    if (!button || !isTrustedClick(event)) return;
    const action = button.dataset.action;
    if (action === "close" || action === "cancel") return close();
    if (action === "example") {
      condition = button.dataset.text ?? "";
      error = "";
      render();
      card.querySelector<HTMLTextAreaElement>("textarea")?.focus();
    }
    if (action === "interval") {
      interval = button.dataset.value === "custom" ? "custom" : Number(button.dataset.value);
      error = "";
      render();
      if (interval === "custom") card.querySelector<HTMLInputElement>('input[name="custom"]')?.focus();
    }
    if (action === "closed") {
      whenClosed = button.dataset.value === "skip" ? "skip" : "open_background";
      render();
    }
    if (action === "blocked" && blocked) void send(BLOCKED[blocked].action?.message);
    if (action === "submit") void submit();
  });
  card.addEventListener("input", (event) => {
    const field = event.target as HTMLInputElement | HTMLTextAreaElement;
    if (field.name === "label") label = field.value;
    if (field.name === "condition") condition = field.value;
    if (field.name === "custom") custom = field.value;
    if (error) {
      error = "";
      card.querySelector(".wf-error")?.remove();
    }
  });
  card.addEventListener("keydown", (event) => {
    // Ctrl/⌘ + Enter 提交；输入框里单按 Enter 也提交（条件是一句话，不需要换行）
    const tag = (event.target as Element).tagName;
    if (event.key === "Enter" && !event.isComposing && (tag === "INPUT" || (tag === "TEXTAREA" && !event.shiftKey))) {
      event.preventDefault();
      void submit();
    }
  });

  function chosenMinutes(): number | null {
    if (interval !== "custom") return interval;
    const value = Number(custom);
    return Number.isInteger(value) && value >= MIN_INTERVAL && value <= MAX_INTERVAL ? value : null;
  }

  function render(): void {
    const presets = [...WATCH_INTERVAL_PRESETS.map((value) => ({ value: String(value), label: value < 60 ? `${value} 分钟` : watchIntervalLabel(value).replace("每 ", "") })), { value: "custom", label: "自定" }];
    const notice = blocked ? BLOCKED[blocked] : null;
    const weak = !blocked && prepare?.weak
      ? prepare.weak === "time"
        ? "这一块去掉时间以后几乎没剩什么字：时间每次都变，扩展比对时会忽略它们，可能一直看不出变化。"
        : "这一块字很少，变化可能不明显。确实只要看这几个字就照常观察。"
      : "";
    card.innerHTML = `
      <header class="wf-head">${icon("watch")}<strong>观察这里</strong><span class="grow"></span>
        <button type="button" class="btn ghost xs icon" data-action="close" title="不观察了（Esc）" aria-label="关闭">${icon("x", "xs")}</button></header>
      ${notice ? `<div class="wf-notice" role="alert" data-testid="watch-form-blocked" data-blocked="${blocked}"><span>${esc(notice.text)}</span>${notice.action ? `<button type="button" class="btn xs" data-action="blocked">${esc(notice.action.label)}</button>` : ""}</div>` : ""}
      ${!prepare && !blocked ? `<p class="wf-muted">正在看这一块…</p>` : ""}
      <label class="wf-field"><span>要观察的是什么</span>
        <input name="label" type="text" maxlength="160" value="${esc(label)}" placeholder="例如：退款列表" aria-label="要观察的是什么" /></label>
      ${prepare?.preview ? `<p class="wf-preview" title="${esc(prepare.preview)}">现在是「${esc(prepare.preview)}」</p>` : ""}
      <label class="wf-field"><span>变成什么样叫我 <em>必填</em></span>
        <textarea name="condition" rows="2" maxlength="500" placeholder="一句话，例如：出现状态是“失败”的行就叫我" aria-label="变成什么样叫我" aria-required="true">${esc(condition)}</textarea></label>
      <div class="wf-examples" aria-label="例子">${EXAMPLES.map((text) => `<button type="button" class="chip" data-action="example" data-text="${esc(text)}">${esc(text)}</button>`).join("")}</div>
      ${weak ? `<p class="wf-weak" data-testid="watch-form-weak">${icon("warn", "xs")}<span>${esc(weak)}</span></p>` : ""}
      <div class="wf-field"><span>多久看一次</span>
        <div class="wf-row"><div class="seg" role="group" aria-label="多久看一次">${presets
          .map((item) => `<button type="button" data-action="interval" data-value="${item.value}" class="${String(interval) === item.value ? "on" : ""}" aria-pressed="${String(interval) === item.value}">${item.label}</button>`)
          .join("")}</div>
          ${interval === "custom" ? `<input name="custom" class="wf-minutes" type="number" min="${MIN_INTERVAL}" max="${MAX_INTERVAL}" step="1" value="${esc(custom)}" placeholder="30" aria-label="每隔几分钟" /><span class="wf-muted">分钟</span>` : ""}</div></div>
      <div class="wf-field"><span>页面没开着时</span>
        <div class="seg" role="group" aria-label="页面没开着时">
          <button type="button" data-action="closed" data-value="open_background" class="${whenClosed === "open_background" ? "on" : ""}" aria-pressed="${whenClosed === "open_background"}">后台打开看一眼</button>
          <button type="button" data-action="closed" data-value="skip" class="${whenClosed === "skip" ? "on" : ""}" aria-pressed="${whenClosed === "skip"}">跳过</button>
        </div></div>
      ${error ? `<p class="wf-error" role="alert">${esc(error)}</p>` : ""}
      <footer class="wf-foot"><span class="wf-muted">变了以后由 omem 判断要不要通知你</span>
        <button type="button" class="btn" data-action="cancel">取消</button>
        <button type="button" class="btn primary" data-action="submit" ${blocked || busy ? "disabled" : ""}>${busy ? "正在登记…" : "观察"}</button></footer>`;
  }

  async function open(next: Element): Promise<void> {
    target = next;
    element = watchElement(next);
    label = element.suggested;
    condition = "";
    error = "";
    prepare = null;
    blocked = undefined;
    interval = 20;
    custom = "";
    whenClosed = "open_background";
    card.hidden = false;
    // 主元素在右侧时放左边，免得挡住要观察的东西（和样式卡一样）
    const rect = next.getBoundingClientRect();
    card.classList.toggle("left", rect.x + rect.width / 2 > window.innerWidth * 0.6);
    render();
    card.querySelector<HTMLTextAreaElement>("textarea")?.focus();
    const my = ++seq;
    const { rawLength, path, attributes, name, heading } = element;
    const response = await send<WatchPageResponse>({ type: "omem-watch:prepare", element: { path, attributes, name, heading }, rawLength });
    if (my !== seq || card.hidden) return;
    if (response?.ok && "prepare" in response) {
      prepare = response.prepare;
      blocked = response.prepare.blocked;
    } else {
      prepare = { count: 0, max: 20 };
      error = (response && !response.ok && response.error) || "扩展后台没有回答，稍后再试。";
    }
    // 保住已经输入的字和焦点位置
    const focused = card.querySelector(":focus") as HTMLInputElement | null;
    const field = focused?.name;
    render();
    if (field) card.querySelector<HTMLInputElement>(`[name="${field}"]`)?.focus();
  }

  async function submit(): Promise<void> {
    if (busy || blocked || !element || !target) return;
    if (!condition.trim()) {
      error = "写一句“变成什么样叫我”，例如“出现失败的行”。";
      render();
      card.querySelector<HTMLTextAreaElement>("textarea")?.focus();
      return;
    }
    const minutes = chosenMinutes();
    if (minutes === null) {
      error = `间隔填 ${MIN_INTERVAL} 到 ${MAX_INTERVAL} 之间的整数分钟。`;
      render();
      card.querySelector<HTMLInputElement>('input[name="custom"]')?.focus();
      return;
    }
    busy = true;
    render();
    const { path, attributes, name, heading } = element;
    const response = await send<WatchPageResponse>({
      type: "omem-watch:create-here",
      input: { element: { path, attributes, name, heading }, label: label.trim() || undefined, condition: condition.trim(), intervalMinutes: minutes, whenClosed }
    });
    busy = false;
    if (response?.ok && "task" in response) {
      const task: WatchTask = response.task;
      host.onDone();
      close();
      host.toast("已经开始观察", true, { label: "去侧边栏看", run: () => void send({ type: "omem-watch:open-side", focus: task.id }) });
      return;
    }
    const failure = response && !response.ok ? response : undefined;
    if (failure?.blocked) blocked = failure.blocked;
    else error = failure?.error || "没能建好，稍后再试。";
    render();
  }

  function close(): void {
    seq++;
    if (card.hidden) return;
    card.hidden = true;
    card.innerHTML = "";
    target = null;
    element = null;
    host.onClose();
  }

  /** 失效任务换一块：直接换，成功了提示一句（后台重读基线、恢复检查）。 */
  async function relocate(id: string, next: Element): Promise<boolean> {
    const { path, attributes, name, heading } = watchElement(next);
    const response = await send<WatchPageResponse>({ type: "omem-watch:relocate", id, element: { path, attributes, name, heading } });
    if (response?.ok && "task" in response) {
      host.toast("已经换成这一块，接着观察", true, { label: "去侧边栏看", run: () => void send({ type: "omem-watch:open-side", focus: id }) });
      return true;
    }
    host.toast((response && !response.ok && response.error) || "没能换好，稍后再试。", false);
    return false;
  }

  return { open, close, relocate, isOpen: () => !card.hidden, element: () => card };
}
