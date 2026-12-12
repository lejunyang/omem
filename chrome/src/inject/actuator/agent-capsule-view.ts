import { brandSvg } from "../../shared/brand";
import { createOverlay, esc, icon, isTrustedClick, type Overlay } from "../overlay/overlay-kit";

// 页面顶部的“助手在操作”胶囊（设计稿 overlay-agent，设计说明第 5 节）：
// “[标志] omem 助手 ● 正在这个标签页里操作 · 第 3 / 5 步 · 暂停 · 停下”；等批准、等登录时写明在等什么。
// 只画，不知道任务从哪来：内容脚本 inject/agent-capsule.ts 收后台的状态调 render，浮层演示页（?agent=1）也用它看样子。
// 整个胶囊 data-capture="hide"：「选择」、录制、助手自己的截图都不带它；宿主 omem-agent-capsule，录制不把点在上面的当操作。
// 按钮只认本人真的点（isTrustedClick），网页用脚本点不动。

export interface CapsuleView {
  /** 正在做（running / queued）、暂停、等你批准、等你登录、等你允许一个名单外的站点 */
  phase: "running" | "paused" | "pending" | "login" | "site";
  /** “第 3 / 5 步”，没有步骤的任务（读页面、发请求）不带 */
  step?: { current: number; total: number };
  /** 等登录时后台给的原因（“页面上有密码框”） */
  reason?: string;
  /** 等你允许的名单外站点（主机） */
  host?: string;
}

/** open-side 只打开侧边栏的「操作」页：批准写请求、允许站点都在那里，胶囊上不做（网页看得见胶囊）。 */
export type CapsuleAction = "pause" | "resume" | "stop" | "open-side";

export const AGENT_CAPSULE_CSS = `
.capsule {
  left: 50%; top: 10px; transform: translateX(-50%); max-width: calc(100vw - 24px);
  pointer-events: auto; display: flex; align-items: center; gap: 8px; padding: 4px 5px 4px 6px;
  border-radius: 999px; background: var(--panel); border: 1px solid var(--line-strong); box-shadow: var(--shadow-lg);
  font-size: 12.5px; white-space: nowrap;
}
.capsule.is-pending, .capsule.is-login, .capsule.is-site { border-color: var(--warn); box-shadow: 0 0 0 3px var(--warn-soft), var(--shadow-lg); }
.capsule .dot.accent { box-shadow: 0 0 0 3px var(--accent-soft); }
.capsule .dot.warn { background: var(--warn); box-shadow: 0 0 0 3px var(--warn-soft); }
.capsule .dot.paused { background: var(--muted); }
.capsule .brand { width: 18px; height: 18px; }
.capsule .who { font-weight: 650; flex: none; margin-right: 2px; }
.capsule .what { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--ink-2); }
.capsule .btn { border-radius: 999px; }
`;

/** 胶囊上那一句：在做写第几步，暂停、等批准、等登录各写在等什么。 */
export function capsuleText(view: CapsuleView): string {
  const step = view.step ? `第 ${view.step.current} / ${view.step.total} 步` : "";
  if (view.phase === "pending") return ["等你批准一个写请求，在侧边栏「操作」里批", step].filter(Boolean).join(" · ");
  if (view.phase === "site") return `要打开名单外的站点 ${view.host ?? ""}，在侧边栏「操作」里允许或拒绝`;
  if (view.phase === "login") return `等你登录${view.reason ? `（${view.reason}）` : ""}，处理好以后点继续`;
  if (view.phase === "paused") return ["已暂停", step].filter(Boolean).join(" · ");
  return ["正在这个标签页里操作", step].filter(Boolean).join(" · ");
}

/** 建胶囊的浮层（一页一个）。 */
export function createCapsuleOverlay(theme?: "light" | "dark"): Overlay {
  return createOverlay({ name: "omem-agent-capsule", css: AGENT_CAPSULE_CSS, theme });
}

/** 画（或换掉）胶囊；view 为 null 时撤掉。onAction 只在本人真的点时调。 */
export function renderCapsule(overlay: Overlay, view: CapsuleView | null, onAction: (action: CapsuleAction) => void): void {
  overlay.layer.querySelector(".capsule")?.remove();
  if (!view) {
    overlay.unmount();
    return;
  }
  const bar = document.createElement("div");
  bar.className = `capsule is-${view.phase}`;
  bar.dataset.capture = "hide";
  bar.setAttribute("role", "status");
  bar.setAttribute("data-testid", "agent-capsule");
  const dot = view.phase === "pending" || view.phase === "login" || view.phase === "site" ? "warn" : view.phase === "paused" ? "paused" : "accent";
  // 等批准、等允许站点：要做的事在侧边栏里，给一个直达按钮；暂停 / 继续在这两种状态下没有意义。
  const toggle = view.phase === "pending" || view.phase === "site"
    ? `<button type="button" class="btn xs" data-action="open-side">${icon("side", "xs")}去侧边栏</button>`
    : view.phase === "paused" || view.phase === "login"
    ? `<button type="button" class="btn xs" data-action="resume">${icon("play", "xs")}继续</button>`
    : `<button type="button" class="btn xs" data-action="pause">${icon("pause", "xs")}暂停</button>`;
  // 标志放最前（认出这是 omem 的），状态点挨着说明那一句（点的颜色说的是“在做 / 暂停 / 等你”）
  bar.innerHTML = `${brandSvg(18)}<span class="who">omem 助手</span><span class="dot ${dot}"></span><span class="what">${esc(capsuleText(view))}</span>${toggle}<button type="button" class="btn xs danger" data-action="stop">停下</button>`;
  bar.addEventListener("click", (event) => {
    const action = (event.target as Element | null)?.closest?.("button")?.getAttribute("data-action") as CapsuleAction | null;
    if (action && isTrustedClick(event)) onAction(action);
  });
  overlay.layer.append(bar);
  overlay.mount();
}
