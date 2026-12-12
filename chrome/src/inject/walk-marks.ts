// 走查清单在页面上的标记（侧边栏「选择」页的「走查」分段，sidepanel/walk/use-walk.ts）：点一条问题，页面上把那个元素
// 框出来、滚到看得见，下面一句话写是什么问题；清单里悬停时临时框一下（不滚动），移开回到点中的那条。
// ISOLATED world 的内容脚本，用 overlay-kit 的 highlightElement（和「选择」、助手在操作的高亮同一种画法）：
// 宿主是 omem-walk-marks，截图时藏（data-capture="hide"），录制和「选择」按 omem- 前缀认出来，点在上面不记、不选。
//
// 什么时候撤：页面上按 Esc；侧边栏关了——画的时候连一个 omem-walk-marks 端口到扩展页面（侧边栏的走查页在听），
// 侧边栏关了端口就断，断了就撤（没有侧边栏在听时端口立刻断，标记也不会留下）。
import { createOverlay, type FollowHandle, highlightElement, rectOf } from "./overlay/overlay-kit";
import { locateProbeElement } from "./overlay/walk-locate";

export const WALK_MARKS_PORT = "omem-walk-marks";

export interface WalkMarkReply {
  found: boolean;
  /** 元素在内嵌的页面（iframe）里：框的是那个 iframe */
  framed?: boolean;
  /** 元素在页面坐标里的位置和视口（提给原型时作定位） */
  rect?: { x: number; y: number; w: number; h: number };
  viewport?: { w: number; h: number };
}

interface WalkMarksApi {
  /** 点中一条：框出来，scroll 为真时滚到看得见 */
  show(sel: string, label: string, scroll: boolean): WalkMarkReply;
  /** 悬停时临时框一下；sel 为空时回到点中的那条 */
  hover(sel: string | null, label: string): WalkMarkReply;
  clear(): void;
}

declare global {
  interface Window {
    __omemWalkMarks?: WalkMarksApi;
  }
}

if (!window.__omemWalkMarks) window.__omemWalkMarks = createWalkMarks();

function createWalkMarks(): WalkMarksApi {
  const overlay = createOverlay({ name: "omem-walk-marks" });
  let pinned: { sel: string; label: string } | null = null;
  let handle: FollowHandle | null = null;
  let port: chrome.runtime.Port | null = null;

  /** 元素在 iframe 里时框 iframe（overlay-kit 的跟随按顶层视口算，iframe 里的坐标对不上）。 */
  function target(sel: string): { element: Element; framed: boolean } | null {
    const element = locateProbeElement(document, sel);
    if (!element) return null;
    let framed = false;
    let el: Element = element;
    for (let hops = 0; el.ownerDocument !== document && hops < 10; hops++) {
      const frame = el.ownerDocument?.defaultView?.frameElement;
      if (!frame) break;
      el = frame;
      framed = true;
    }
    return { element: el, framed };
  }

  function draw(sel: string, label: string, scroll: boolean): WalkMarkReply {
    handle?.destroy();
    handle = null;
    const hit = target(sel);
    if (!hit) {
      overlay.unmount();
      return { found: false };
    }
    if (scroll) hit.element.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" as ScrollBehavior });
    handle = highlightElement(overlay, hit.element, hit.framed ? `${label}（在内嵌的页面里）` : label, { icon: "flag" });
    keepAlive();
    const r = rectOf(hit.element);
    return {
      found: true,
      ...(hit.framed ? { framed: true } : {}),
      rect: { x: Math.round(r.x + scrollX), y: Math.round(r.y + scrollY), w: Math.round(r.width), h: Math.round(r.height) },
      viewport: { w: innerWidth, h: innerHeight }
    };
  }

  function clear(): void {
    pinned = null;
    handle?.destroy();
    handle = null;
    overlay.unmount();
    port?.disconnect();
    port = null;
  }

  /** 侧边栏开着才留标记：连一个端口，断了就撤。 */
  function keepAlive(): void {
    if (port) return;
    try {
      port = chrome.runtime.connect({ name: WALK_MARKS_PORT });
      port.onDisconnect.addListener(() => {
        port = null;
        clear();
      });
    } catch {
      // 扩展刚更新过、旧的内容脚本连不上：不留标记
      clear();
    }
  }

  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && handle) clear();
    },
    true
  );

  return {
    show(sel, label, scroll) {
      pinned = { sel, label };
      return draw(sel, label, scroll);
    },
    hover(sel, label) {
      if (sel) return draw(sel, label, false);
      if (pinned) return draw(pinned.sel, pinned.label, false);
      handle?.destroy();
      handle = null;
      overlay.unmount();
      return { found: false };
    },
    clear
  };
}
