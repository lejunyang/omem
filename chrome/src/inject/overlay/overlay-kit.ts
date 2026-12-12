// 页面浮层的小库：注入网页的内容脚本（选择、录制，以后的助手在操作、观察）都用它画贴在页面上的东西。
// 管这几件事，免得每个浮层各写一套：
// - 隔离：一个自定义元素做宿主（行内 all: initial，挡住网页对它的样式），里面一个 Shadow DOM，样式只在里面生效；
// - token：shared/ui/tokens.css 构建时换到 :host 上（overlay-tokens.ts），和扩展其余界面同一套颜色，深浅跟着系统；
// - 截图时隐藏：hideForCapture 把同一页上所有浮层的工具条、卡片、提示、控制条藏起来，高亮和距离线按需留下；
// - 不被记成操作：宿主的标签名都以 omem- 开头，录制脚本见到 isOverlayNode 就不记（点控制条不算一步）；
// - 跟随元素：follow 在滚动、缩放、元素大小变化时重画；highlightElement / markRegion 是两种现成的画法；
// - 销毁：destroy 拿掉宿主、停掉所有跟随。
//
// Shadow DOM 用 open：e2e 和截图脚本要能找到里面的按钮（Playwright 只穿透 open 的）。网页的脚本因此也读得到里面的字，
// 里面只有网页自己的东西（元素的选择器、样式、计时），不放令牌和别的页面的内容；按钮只认 isTrusted 的点击
// （isTrustedClick），网页用脚本点不动“停止”“记下”。
import { EXTRA_ICONS, type ExtraIconName } from "../../shared/ui/icons/extra-icons";
import { ICONS, type IconName } from "../../shared/ui/icons/icons";
import { OVERLAY_KIT_CSS } from "./overlay-kit-style";
import { inflate, placeCallout, placeTag, type Rect } from "./overlay-place";
import { OVERLAY_TOKENS_CSS } from "./overlay-tokens";

export type { Rect } from "./overlay-place";

/** 截图时这一个浮层怎么藏：all 全藏，chrome 只藏工具条这类（data-capture="hide"），留下标注（data-capture="mark"） */
type CaptureMode = "all" | "chrome" | null;

interface Registered {
  setCapturing(mode: CaptureMode): void;
}

declare global {
  interface Window {
    /** 同一页上的所有浮层（同一个扩展的内容脚本共用一个隔离的 window）：截图时一起藏 */
    __omemOverlays?: Set<Registered>;
  }
}

function registry(): Set<Registered> {
  if (!window.__omemOverlays) window.__omemOverlays = new Set();
  return window.__omemOverlays;
}

export interface Overlay {
  readonly host: HTMLElement;
  readonly root: ShadowRoot;
  /** 浮层里所有东西的容器（position: fixed 铺满视口，不挡鼠标） */
  readonly layer: HTMLElement;
  $<T extends Element>(selector: string): T;
  /** 放进页面（已经在就不动；被网页拿掉了会重新放回去） */
  mount(): void;
  unmount(): void;
  destroy(): void;
  /** 事件是不是落在这个浮层里 */
  contains(event: Event): boolean;
  /**
   * 截图前调：把这一页所有浮层的工具条、卡片、提示藏起来（keepMarks 为 true 时这一个浮层的高亮和距离线留着，
   * 别的浮层全藏），等两帧画完再返回；截完调返回的函数恢复。
   */
  hideForCapture(keepMarks?: boolean): Promise<() => void>;
}

/** 浮层的宿主元素：标签名以 omem- 开头（录制脚本靠这个认出来，不把点在浮层上的当成操作）。 */
export function isOverlayNode(node: unknown): boolean {
  const tag = (node as { tagName?: unknown } | null)?.tagName;
  return typeof tag === "string" && tag.startsWith("OMEM-");
}

/** 本人真的点了（不是网页脚本 dispatch 的假点击） */
export function isTrustedClick(event: Event): boolean {
  return event.isTrusted;
}

/**
 * 建一个浮层。name 是宿主的标签名（必须以 omem- 开头，例如 omem-pick-root），css 是这个浮层自己的版式，
 * html 是 .kit 里的初始内容。theme 只给截图和组件一览强制深浅色用。
 */
export function createOverlay(options: { name: string; css?: string; html?: string; theme?: "light" | "dark" }): Overlay {
  if (!options.name.startsWith("omem-")) throw new Error("浮层的宿主标签名要以 omem- 开头");
  const host = document.createElement(options.name);
  host.style.cssText = "all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;";
  if (options.theme) host.setAttribute("data-theme", options.theme);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${OVERLAY_TOKENS_CSS}${OVERLAY_KIT_CSS}${options.css ?? ""}</style><div class="kit">${options.html ?? ""}</div>`;
  const layer = root.querySelector(".kit") as HTMLElement;
  // 浮层里的输入框打字时，按键不再往外冒到网页（网页的快捷键不该被触发）；网页在捕获阶段挂的监听照样先到，管不了。
  for (const type of ["keydown", "keyup", "keypress"]) root.addEventListener(type, (event) => event.stopPropagation());

  const entry: Registered = {
    setCapturing(mode) {
      if (mode) host.setAttribute("data-capturing", mode);
      else host.removeAttribute("data-capturing");
    }
  };
  registry().add(entry);

  const overlay: Overlay = {
    host,
    root,
    layer,
    $: <T extends Element>(selector: string) => root.querySelector(selector) as T,
    mount() {
      if (!host.isConnected) document.documentElement.appendChild(host);
    },
    unmount() {
      host.remove();
    },
    destroy() {
      host.remove();
      registry().delete(entry);
    },
    contains(event) {
      return event.composedPath().includes(host);
    },
    async hideForCapture(keepMarks = false) {
      const all = [...registry()];
      for (const item of all) item.setCapturing(item === entry && keepMarks ? "chrome" : "all");
      await nextPaint();
      return () => {
        for (const item of all) item.setCapturing(null);
      };
    }
  };
  return overlay;
}

/** 图标的 SVG（shared/ui/icons/icons.ts 和 extra-icons.ts 里同一套线性图标） */
export function icon(name: IconName | ExtraIconName, size: "md" | "sm" | "xs" = "sm"): string {
  const body = (ICONS as Record<string, string>)[name] ?? (EXTRA_ICONS as Record<string, string>)[name] ?? "";
  return `<svg class="i ${size === "md" ? "" : size}" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${body}</svg>`;
}

/** 转义成能放进 innerHTML 的文字 */
export function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** 等两帧：浮层改了样式以后，截图前要等它真的画出来 */
export function nextPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

export function rectOf(element: Element): Rect {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

/** 把一个绝对定位的块放到视口坐标上 */
export function place(node: HTMLElement, rect: Partial<Rect>): void {
  if (rect.x !== undefined) node.style.left = `${rect.x}px`;
  if (rect.y !== undefined) node.style.top = `${rect.y}px`;
  if (rect.width !== undefined) node.style.width = `${rect.width}px`;
  if (rect.height !== undefined) node.style.height = `${rect.height}px`;
}

/**
 * 跟着一个元素：滚动（任何一层滚动容器）、窗口大小、元素自己大小变化时调 draw；元素从页面上没了调 draw(null)。
 * 返回停止跟随的函数。同一帧里多次变化只画一次。
 */
export function follow(target: Element, draw: (rect: Rect | null) => void): () => void {
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      draw(target.isConnected ? rectOf(target) : null);
    });
  };
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
  observer?.observe(target);
  window.addEventListener("scroll", schedule, true);
  window.addEventListener("resize", schedule);
  draw(rectOf(target));
  return () => {
    cancelAnimationFrame(frame);
    observer?.disconnect();
    window.removeEventListener("scroll", schedule, true);
    window.removeEventListener("resize", schedule);
  };
}

export interface FollowHandle {
  /** 换一句话 */
  update(text: string): void;
  destroy(): void;
}

/**
 * 高亮一个元素并配一句话（设计稿 overlay-agent：助手正在点的元素）：蓝框加外发光，下方一个深色气泡写一句说明，
 * 可选一个按钮（例如「暂停」，只认本人真的点）。放不下时气泡翻到上方。都标 data-capture="hide"，不进截图。
 */
export function highlightElement(
  overlay: Overlay,
  target: Element,
  text: string,
  options: { icon?: IconName | ExtraIconName; action?: { label: string; onClick: () => void } } = {}
): FollowHandle {
  const box = document.createElement("div");
  box.className = "box focus";
  box.dataset.capture = "hide";
  const bubble = document.createElement("div");
  bubble.className = "callout below";
  bubble.dataset.capture = "hide";
  bubble.setAttribute("role", "status");
  const render = (value: string) => {
    bubble.innerHTML = `${options.icon ? icon(options.icon) : ""}<span>${esc(value)}</span>${options.action ? `<button type="button" class="btn xs">${esc(options.action.label)}</button>` : ""}`;
    bubble.querySelector("button")?.addEventListener("click", (event) => {
      if (isTrustedClick(event)) options.action?.onClick();
    });
  };
  render(text);
  overlay.layer.append(box, bubble);
  overlay.mount();
  const stop = follow(target, (rect) => {
    box.hidden = bubble.hidden = !rect;
    if (!rect) return;
    place(box, inflate(rect, 3));
    const size = { width: bubble.offsetWidth, height: bubble.offsetHeight };
    const spot = placeCallout(inflate(rect, 3), size, { width: innerWidth, height: innerHeight });
    place(bubble, spot);
    bubble.className = `callout ${spot.placement}`;
    bubble.style.setProperty("--arrow-x", `${spot.arrowX}px`);
  });
  return {
    update(value) {
      render(value);
    },
    destroy() {
      stop();
      box.remove();
      bubble.remove();
    }
  };
}

/**
 * 在一块内容上画虚线框加小胶囊（设计稿 overlay-agent：观察的那一块，“观察 · 超过五万提醒 · 每 30 分钟”）。
 * 胶囊横跨框的上边、靠右。
 */
export function markRegion(
  overlay: Overlay,
  target: Element,
  text: string,
  options: {
    icon?: IconName | ExtraIconName;
    /** 胶囊里的状态点（观察的正常、找不到、失效） */
    dot?: () => "ok" | "warn" | "danger" | "muted";
    /** 胶囊可以点（只认本人真的点）：这时它是一个按钮，title 是读屏和悬停的说明 */
    onClick?: () => void;
    title?: string;
  } = {}
): FollowHandle {
  const box = document.createElement("div");
  box.className = "box watch";
  box.dataset.capture = "hide";
  const tag = document.createElement(options.onClick ? "button" : "span");
  tag.className = options.onClick ? "tag clickable" : "tag";
  tag.dataset.capture = "hide";
  if (options.onClick) {
    (tag as HTMLButtonElement).type = "button";
    if (options.title) tag.title = options.title;
    tag.addEventListener("click", (event) => {
      if (isTrustedClick(event)) options.onClick?.();
    });
  }
  const render = (value: string) =>
    (tag.innerHTML = `${options.icon ? icon(options.icon, "xs") : ""}${options.dot ? `<i class="dot tag-dot is-${options.dot()}"></i>` : ""}<span class="tag-text">${esc(value)}</span>`);
  render(text);
  overlay.layer.append(box, tag);
  overlay.mount();
  const stop = follow(target, (rect) => {
    box.hidden = tag.hidden = !rect;
    if (!rect) return;
    const outer = inflate(rect, 5);
    place(box, outer);
    place(tag, placeTag(outer, { width: tag.offsetWidth, height: tag.offsetHeight }, { width: innerWidth, height: innerHeight }));
  });
  return {
    update(value) {
      render(value);
    },
    destroy() {
      stop();
      box.remove();
      tag.remove();
    }
  };
}
