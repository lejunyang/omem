// 「选择」（代码里叫 pick）：页面上选元素、框区域、截图的界面。ISOLATED world 内容脚本，由后台按需注入（activeTab 或站点授权）。
// 界面用 overlay-kit.ts 画在 Shadow DOM 里（设计稿 overlay-pick）：不受页面样式影响，也不改页面样式，颜色是扩展的 token，
// 深浅跟着系统。截图由后台做，这里只负责选取、测量和整页滚动；截图前经 overlay-kit 藏起工具条、样式卡和提示
// （同一页上录制的控制条也一起藏），高亮和距离线按「标注」留下。
import {
  describeMeasures,
  groupPickStyles,
  measureBetween,
  padRect,
  PICK_STYLE_PROPERTIES,
  type PickComputedStyle,
  type PickElement,
  type PickKind,
  type PickMeasure,
  type PickRect,
  type PickSpacing,
  planPageCapture,
  shortSelector,
  unionRect
} from "../shared/pick/pick";
import { brandSvg } from "../shared/brand";
import type { PickCommitPayload, PickResponse, PickStartMode } from "../shared/pick/pick-messages";
import { SIDEPANEL_OPEN_MESSAGE } from "../shared/sidepanel";
import { elementContext, pageContext } from "./actuator/dom-context";
import { createOverlay, esc, icon, isOverlayNode, isTrustedClick, nextPaint } from "./overlay/overlay-kit";
import { pickRegionCandidate, placeCorner, placeLabel } from "./overlay/overlay-place";
import { PICK_OVERLAY_CSS } from "./overlay/pick-overlay-style";
import { createWatchForm } from "./overlay/watch-form";
import { WATCH_FORM_CSS } from "./overlay/watch-form-style";

/** 失效的观察任务「重新选一块」：进入「选择」时带上，选好以后换掉它的定位（inject/overlay/watch-form.ts 的 relocate） */
export interface PickRelocate {
  id: string;
  label: string;
}

interface PickApi {
  activate(mode: PickStartMode, relocate?: PickRelocate | null): void;
}

declare global {
  interface Window {
    __omemPick?: PickApi;
  }
}

if (!window.__omemPick) window.__omemPick = createPicker();

function createPicker(): PickApi {
  let active = false;
  let mode: "element" | "region" = "element";
  let hovered: Element | null = null;
  let primary: Element | null = null;
  const secondaries: Element[] = [];
  let region: PickRect | null = null;
  let dragStart: { x: number; y: number } | null = null;
  let withMarks = true;
  let busy = false;
  let relocating: PickRelocate | null = null;

  const kit = createOverlay({
    name: "omem-pick-root",
    css: PICK_OVERLAY_CSS + WATCH_FORM_CSS,
    html: `
    <div class="layer marks" data-capture="mark"></div>
    <div class="layer hover" data-capture="hide"></div>
    <div class="region-catcher" hidden></div>
    <div class="toolbar bar" role="toolbar" aria-label="选择" data-capture="hide">
      ${brandSvg(20)}
      <div class="seg" role="group" aria-label="方式">
        <button type="button" data-mode="element" title="单击选中元素（E）">元素</button>
        <button type="button" data-mode="region" title="拖动框选区域（R）">区域</button>
        <button type="button" data-action="viewport" title="截当前可视区（V）">可视区</button>
        <button type="button" data-action="page" title="截整页（P）">整页</button>
      </div>
      <span class="vsep"></span>
      <button type="button" class="check" role="checkbox" aria-checked="true" data-role="marks" title="截图里保留高亮和距离线"><span class="box">${icon("check")}</span>标注</button>
      <span class="vsep"></span>
      <button type="button" class="btn" data-action="watch" disabled title="写一句“变成什么样叫我”，扩展定时看这一块，变了交给 omem 判断">${icon("watch")}<span class="watch-label">观察这里</span></button>
      <button type="button" class="btn primary" data-action="commit" disabled title="记下（Enter）">记下<kbd>Enter</kbd></button>
      <button type="button" class="btn ghost icon" data-action="sidepanel" title="打开侧边栏，看记下的内容（Alt+Shift+S）" aria-label="打开侧边栏">${icon("side")}</button>
      <button type="button" class="btn ghost icon" data-action="close" title="退出（Esc）" aria-label="退出">${icon("x")}</button>
    </div>
    <aside class="card style-card" data-capture="hide" hidden></aside>
    <div class="hint-pill" data-capture="hide" aria-live="polite"></div>
    <div class="card toast" data-capture="hide" role="status" hidden></div>`
  });
  const $ = kit.$;
  const marksLayer = $<HTMLDivElement>(".marks");
  const hoverLayer = $<HTMLDivElement>(".hover");
  const catcher = $<HTMLDivElement>(".region-catcher");
  const toolbar = $<HTMLDivElement>(".toolbar");
  const card = $<HTMLElement>(".style-card");
  const toast = $<HTMLDivElement>(".toast");
  const hint = $<HTMLDivElement>(".hint-pill");
  const commitButton = $<HTMLButtonElement>('[data-action="commit"]');
  const marksToggle = $<HTMLButtonElement>('[data-role="marks"]');
  const watchButton = $<HTMLButtonElement>('[data-action="watch"]');
  const watchForm = createWatchForm({
    kit,
    toast: (text, ok, action) => showToast(text, ok, action),
    onClose: () => {
      if (active) render();
    },
    onDone: () => {
      primary = null;
      secondaries.length = 0;
      region = null;
    }
  });

  // 工具条和样式卡上的按钮只认本人真的点（网页脚本 dispatch 的点击不算，见 overlay-kit 的说明）。
  toolbar.addEventListener("click", (event) => {
    const button = (event.target as Element).closest("button");
    if (!button || !isTrustedClick(event)) return;
    if (button.dataset.mode) setMode(button.dataset.mode as "element" | "region");
    const action = button.dataset.action;
    if (action === "viewport") void commit("viewport");
    if (action === "page") void commit("page");
    if (action === "commit") void commit(mode === "region" ? "region" : "element");
    if (action === "watch") void startWatch();
    if (action === "sidepanel") openSidepanel();
    if (action === "close") deactivate();
    if (button === marksToggle) {
      withMarks = !withMarks;
      marksToggle.setAttribute("aria-checked", String(withMarks));
    }
  });
  card.addEventListener("click", (event) => {
    const button = (event.target as Element).closest("button");
    if (!isTrustedClick(event)) return;
    if (button?.dataset.action === "remove") {
      secondaries.splice(Number(button.dataset.index), 1);
      render();
    }
    if (button?.dataset.action === "copy" && primary) void navigator.clipboard.writeText(cardText());
  });

  catcher.addEventListener("mousedown", (event) => {
    event.preventDefault();
    dragStart = { x: event.clientX, y: event.clientY };
    region = { x: event.clientX, y: event.clientY, width: 0, height: 0 };
    render();
  });
  catcher.addEventListener("mousemove", (event) => {
    if (!dragStart) return;
    region = {
      x: Math.min(dragStart.x, event.clientX),
      y: Math.min(dragStart.y, event.clientY),
      width: Math.abs(event.clientX - dragStart.x),
      height: Math.abs(event.clientY - dragStart.y)
    };
    render();
  });
  catcher.addEventListener("mouseup", () => {
    dragStart = null;
    if (region && (region.width < 4 || region.height < 4)) region = null;
    render();
  });

  // 落在任何一个 omem 浮层上的（自己的工具条，录制的控制条）都不算选页面：不拦、不高亮。
  function isOurs(event: Event): boolean {
    return kit.contains(event) || event.composedPath().some(isOverlayNode);
  }

  // 页面事件在捕获阶段拦下：元素模式下点击只用来选取，不触发页面行为；按住 Alt 时放行，方便先展开菜单再选。
  const onMove = (event: MouseEvent) => {
    if (!active || mode !== "element" || isOurs(event) || event.altKey || watchForm.isOpen()) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target !== hovered) {
      hovered = target;
      render();
    }
  };
  const onClick = (event: MouseEvent) => {
    if (!active || mode !== "element" || isOurs(event) || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    // 表单是给上一次选中的元素的：换了选择就收起（写了一半的不留）
    if (watchForm.isOpen()) watchForm.close();
    if (event.shiftKey && primary && target !== primary) {
      const index = secondaries.indexOf(target);
      if (index >= 0) secondaries.splice(index, 1);
      else secondaries.push(target);
    } else {
      primary = target === primary ? null : target;
      secondaries.length = 0;
    }
    render();
  };
  const swallow = (event: Event) => {
    if (active && mode === "element" && !isOurs(event) && !(event as MouseEvent).altKey) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const onKey = (event: KeyboardEvent) => {
    if (!active || busy) return;
    // 在文档上捕获时，Shadow DOM 里的输入框被换成了宿主元素：真正的目标要看 composedPath 的第一个
    const inner = event.composedPath()[0] as Element | undefined;
    const editing = isOurs(event) && (inner?.tagName === "INPUT" || inner?.tagName === "TEXTAREA");
    // 「观察这里」的表单开着：Esc 收起表单，其余按键都留给表单（不当成「选择」的快捷键）
    if (watchForm.isOpen()) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        watchForm.close();
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (relocating && !region && !primary) {
        relocating = null;
        render();
      } else if (region || primary) {
        region = null;
        primary = null;
        secondaries.length = 0;
        render();
      } else {
        deactivate();
      }
      return;
    }
    if (editing || event.ctrlKey || event.metaKey) return;
    if (event.key === "Enter" && canCommit()) {
      event.preventDefault();
      void commit(mode === "region" ? "region" : "element");
    }
    const key = event.key.toLowerCase();
    if (key === "e") setMode("element");
    if (key === "r") setMode("region");
    if (key === "v") void commit("viewport");
    if (key === "p") void commit("page");
  };
  const onViewportChange = () => {
    if (active) render();
  };

  function setMode(next: "element" | "region"): void {
    mode = next;
    region = null;
    hovered = null;
    render();
  }

  function activate(startMode: PickStartMode, relocate: PickRelocate | null = null): void {
    relocating = relocate && typeof relocate.id === "string" ? { id: relocate.id, label: String(relocate.label ?? "") } : null;
    if (!active) {
      active = true;
      kit.mount();
      document.addEventListener("mousemove", onMove, true);
      document.addEventListener("click", onClick, true);
      for (const type of ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "contextmenu"]) document.addEventListener(type, swallow, true);
      document.addEventListener("keydown", onKey, true);
      window.addEventListener("scroll", onViewportChange, true);
      window.addEventListener("resize", onViewportChange);
    }
    if (startMode === "viewport" || startMode === "page") {
      setMode("element");
      // popup 关闭、页面重新获得焦点后再截，避免截到正在消失的弹层。
      setTimeout(() => void commit(startMode), 250);
      return;
    }
    setMode(startMode);
  }

  function deactivate(): void {
    watchForm.close();
    relocating = null;
    active = false;
    hovered = null;
    primary = null;
    secondaries.length = 0;
    region = null;
    kit.unmount();
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onClick, true);
    for (const type of ["mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "contextmenu"]) document.removeEventListener(type, swallow, true);
    document.removeEventListener("keydown", onKey, true);
    window.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onViewportChange);
  }

  function canCommit(): boolean {
    return mode === "region" ? Boolean(region) : Boolean(primary);
  }

  /** 框的区域落到哪个元素上：区域中心那一点往外第一个把区域包住、又不比区域大太多的元素；落不到返回 null。 */
  function regionElement(): Element | null {
    if (!region) return null;
    const stack = document.elementsFromPoint(region.x + region.width / 2, region.y + region.height / 2).filter((element) => !isOverlayNode(element) && element !== document.documentElement);
    const index = pickRegionCandidate(stack.map(rectOf), region);
    return index >= 0 ? stack[index] : null;
  }

  /** 「观察这里」：重新选一块时直接换定位；否则出表单。 */
  async function startWatch(): Promise<void> {
    if (!canCommit() || busy) return;
    const target = mode === "region" ? regionElement() : primary;
    if (!target) {
      showToast("框的这一块落不到一个元素上：换成「元素」点一张卡片或一张表", false);
      return;
    }
    if (relocating) {
      busy = true;
      try {
        if (await watchForm.relocate(relocating.id, target)) {
          relocating = null;
          primary = null;
          secondaries.length = 0;
          region = null;
          render();
        }
      } finally {
        busy = false;
      }
      return;
    }
    toast.hidden = true;
    hovered = null;
    await watchForm.open(target);
    render();
  }

  // ---------- 绘制 ----------

  function render(): void {
    for (const button of toolbar.querySelectorAll<HTMLButtonElement>("[data-mode]")) {
      button.classList.toggle("on", button.dataset.mode === mode);
      button.setAttribute("aria-pressed", String(button.dataset.mode === mode));
    }
    catcher.hidden = mode !== "region";
    commitButton.disabled = !canCommit() || watchForm.isOpen();
    watchButton.disabled = !canCommit() || watchForm.isOpen();
    watchButton.classList.toggle("primary", Boolean(relocating));
    watchButton.querySelector(".watch-label")!.textContent = relocating ? "换成这一块" : "观察这里";
    commitButton.hidden = Boolean(relocating);
    // 底部一条快捷键提示（设计稿 overlay-pick 底部的深色胶囊），跟着现在能做什么变。
    hint.innerHTML = relocating
      ? `重新选要观察的一块（原来是「${esc(relocating.label)}」）· 选好点「换成这一块」 · <kbd>Esc</kbd> 不换了`
      : mode === "region"
        ? region
          ? `${Math.round(region.width)} × ${Math.round(region.height)} · <kbd>Enter</kbd> 记下 · <kbd>Esc</kbd> 重选`
          : `拖动框选一块区域 · <kbd>E</kbd> 回到选元素 · <kbd>Esc</kbd> 退出`
        : primary
          ? `按住 <kbd>Shift</kbd> 再点量距离 · <kbd>Enter</kbd> 记下 · <kbd>Esc</kbd> 重选`
          : `<kbd>Esc</kbd> 退出 · 点一下选中 · 按住 <kbd>Alt</kbd> 可操作页面 · <kbd>V</kbd> 可视区 · <kbd>P</kbd> 整页`;

    hoverLayer.replaceChildren();
    if (mode === "element" && hovered && hovered !== primary && !secondaries.includes(hovered)) {
      hoverLayer.append(...boxModel(hovered));
      positionPending(hoverLayer);
      if (primary) hoverLayer.append(...measureMarks(measureBetween(rectOf(primary), rectOf(hovered)), true));
    }

    marksLayer.replaceChildren();
    if (mode === "region" && region) {
      marksLayer.append(div("box sel region", region));
      addLabel(marksLayer, `${Math.round(region.width)} × ${Math.round(region.height)}`, region, "");
    }
    if (mode === "element" && primary) {
      const primaryRect = rectOf(primary);
      const framed = inflateBy(primaryRect, 2);
      marksLayer.append(div("box sel", framed));
      addLabel(marksLayer, `${describe(primary)}  ${Math.round(primaryRect.width)}×${Math.round(primaryRect.height)}`, framed, "");
      secondaries.forEach((element, index) => {
        const rect = inflateBy(rectOf(element), 2);
        marksLayer.append(div("box alt", rect), ...measureMarks(measureBetween(primaryRect, rectOf(element)), false));
        addCorner(marksLayer, `${index + 1}`, rect);
      });
    }
    renderCard();
  }

  function boxModel(element: Element): HTMLElement[] {
    const rect = rectOf(element);
    const style = getComputedStyle(element);
    const n = (value: string) => Number.parseFloat(value) || 0;
    const margin = { t: n(style.marginTop), r: n(style.marginRight), b: n(style.marginBottom), l: n(style.marginLeft) };
    const padding = { t: n(style.paddingTop) + n(style.borderTopWidth), r: n(style.paddingRight) + n(style.borderRightWidth), b: n(style.paddingBottom) + n(style.borderBottomWidth), l: n(style.paddingLeft) + n(style.borderLeftWidth) };
    const outer = { x: rect.x - margin.l, y: rect.y - margin.t, width: rect.width + margin.l + margin.r, height: rect.height + margin.t + margin.b };
    const content = { x: rect.x + padding.l, y: rect.y + padding.t, width: Math.max(0, rect.width - padding.l - padding.r), height: Math.max(0, rect.height - padding.t - padding.b) };
    return [
      div("box-margin", outer),
      div("box-padding", rect),
      div("box-content", content),
      labelNode(`${describe(element)}  ${Math.round(rect.width)}×${Math.round(rect.height)}`, rect, "dark")
    ];
  }

  function measureMarks(measures: PickMeasure[], transient: boolean): HTMLElement[] {
    return measures.flatMap((measure) => {
      const horizontal = measure.axis === "x";
      const line = document.createElement("div");
      line.className = `measure ${horizontal ? "h" : "v"}${transient ? " transient" : ""}`;
      line.style.left = `${Math.min(measure.x1, measure.x2)}px`;
      line.style.top = `${Math.min(measure.y1, measure.y2)}px`;
      line.style[horizontal ? "width" : "height"] = `${Math.abs(horizontal ? measure.x2 - measure.x1 : measure.y2 - measure.y1)}px`;
      const tag = document.createElement("span");
      tag.className = "measure-tag";
      tag.textContent = `${measure.value} px`;
      tag.style.left = `${(measure.x1 + measure.x2) / 2}px`;
      tag.style.top = `${(measure.y1 + measure.y2) / 2}px`;
      return [line, tag];
    });
  }

  function renderCard(): void {
    if (mode !== "element" || !primary || watchForm.isOpen()) {
      card.hidden = true;
      return;
    }
    const info = elementInfo(primary);
    const rect = rectOf(primary);
    card.hidden = false;
    // 主元素在右侧时卡片放左边，免得挡住要看的东西。
    card.classList.toggle("left", rect.x + rect.width / 2 > window.innerWidth * 0.6);
    const groups = info.styles
      .map(
        (group) => `<section><h4>${esc(group.title)}</h4><dl>${group.items
          .map((item) => `<dt>${esc(item.label)}</dt><dd>${item.color ? `<i class="swatch" style="background:${esc(item.color)}"></i>` : ""}<span>${esc(item.value)}</span></dd>`)
          .join("")}</dl></section>`
      )
      .join("");
    const spacing = secondaries.length
      ? `<section><h4>间距</h4><ol class="spacing">${secondaries
          .map((element, index) => `<li><span class="badge-no">${index + 1}</span><code>${esc(describe(element))}</code><span>${esc(describeMeasures(measureBetween(rect, rectOf(element))))}</span><button type="button" class="btn ghost xs icon" data-action="remove" data-index="${index}" title="移除" aria-label="移除">${icon("x", "xs")}</button></li>`)
          .join("")}</ol></section>`
      : `<p class="tip">Shift + 单击其他元素，量它们和主元素之间的距离。</p>`;
    card.innerHTML = `<header><code>${esc(info.selector)}</code><span>${Math.round(rect.width)} × ${Math.round(rect.height)}</span></header>
      ${info.text ? `<p class="text">「${esc(info.text)}」</p>` : ""}
      ${groups || `<p class="tip">没有需要关注的样式。</p>`}
      ${spacing}
      <footer><button type="button" class="btn xs" data-action="copy">${icon("copy", "xs")}复制样式</button></footer>`;
  }

  function cardText(): string {
    if (!primary) return "";
    const info = elementInfo(primary);
    return [info.selector, ...info.styles.map((group) => `${group.title}：${group.items.map((item) => `${item.label} ${item.value}`).join("；")}`)].join("\n");
  }

  // ---------- 记下 ----------

  async function commit(kind: PickKind): Promise<void> {
    if (busy) return;
    if ((kind === "element" || kind === "region") && !canCommit()) return;
    busy = true;
    try {
      if (kind === "element" && primary) ensureVisible(primary);
      const payload = kind === "page" ? await capturePage() : collect(kind);
      if (!payload) return;
      const response = await sendCommit(payload, kind !== "page" && withMarks && kind !== "viewport");
      if (response?.ok) {
        showToast(`已记下 #${response.seq}`, true);
        primary = null;
        secondaries.length = 0;
        region = null;
        render();
      } else {
        showToast(response?.error || "截图失败", false);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), false);
    } finally {
      busy = false;
    }
  }

  function collect(kind: PickKind): PickCommitPayload | null {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const base = { pageUrl: location.href, pageTitle: document.title, pageContext: pageContext(), viewport };
    if (kind === "viewport") {
      const clip = { x: 0, y: 0, ...viewport };
      return { ...base, kind, clip, rect: { ...clip, x: scrollX, y: scrollY }, elements: [], spacings: [] };
    }
    if (kind === "region" && region) {
      return { ...base, kind, clip: region, rect: toPage(region), elements: [], spacings: [] };
    }
    if (kind === "element" && primary) {
      const all = [primary, ...secondaries];
      // 记下时才取完整上下文（路径、属性、精简 HTML）：大元素算一次就够，卡片刷新不用每次都算。
      const elements = all.map((element) => elementInfo(element, true));
      const primaryRect = rectOf(primary);
      const spacings: PickSpacing[] = secondaries.map((element, index) => {
        const measures = measureBetween(primaryRect, rectOf(element));
        return { to: index + 1, label: describeMeasures(measures), measures };
      });
      const marks = withMarks ? [...marksLayer.children].map((node) => rectOf(node)) : [];
      const clip = padRect(unionRect([...all.map(rectOf), ...marks])!, 12, viewport);
      return { ...base, kind, clip, rect: toPage(primaryRect), elements, spacings };
    }
    return null;
  }

  async function sendCommit(payload: PickCommitPayload, keepMarks: boolean): Promise<PickResponse | undefined> {
    // 截图时只留标注（可关）：工具条、样式卡、悬停框、提示都藏起来；同一页上录制的控制条和红框也一起藏（overlay-kit）。
    catcher.hidden = true;
    const restore = await kit.hideForCapture(keepMarks);
    try {
      return (await chrome.runtime.sendMessage({ type: "omem-pick:commit", payload })) as PickResponse | undefined;
    } finally {
      restore();
      render();
    }
  }

  /** 整页：CDP 开启时后台一次截完；否则逐屏滚动截取，从第二屏起藏掉 fixed / sticky 元素避免重复。 */
  async function capturePage(): Promise<PickCommitPayload | null> {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const docWidth = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0, viewport.width);
    const docHeight = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0, viewport.height);
    const plan = planPageCapture(docHeight, viewport.height, window.devicePixelRatio);
    const base: PickCommitPayload = {
      kind: "page",
      clip: { x: 0, y: 0, ...viewport },
      rect: { x: 0, y: 0, width: docWidth, height: plan.height },
      elements: [],
      spacings: [],
      pageUrl: location.href,
      pageTitle: document.title,
      pageContext: pageContext(),
      viewport,
      page: { width: docWidth, height: plan.height, truncated: plan.truncated }
    };
    const begin = (await chrome.runtime.sendMessage({ type: "omem-pick:grab-begin" })) as { ok: boolean; cdp?: boolean; error?: string } | undefined;
    if (!begin?.ok) throw new Error(begin?.error || "无法开始整页截图");
    // 逐屏截时整个浮层都不要（标注也不要），录制的控制条也藏
    const restore = await kit.hideForCapture(false);
    const savedX = scrollX;
    const savedY = scrollY;
    const hidden: Array<[HTMLElement, string]> = [];
    try {
      if (begin.cdp) return base;
      for (const [index, position] of plan.positions.entries()) {
        window.scrollTo(0, position);
        await nextPaint();
        await sleep(120);
        if (index === 1) hideFixedElements(hidden);
        const grabbed = (await chrome.runtime.sendMessage({ type: "omem-pick:grab", scrollY: window.scrollY })) as PickResponse | undefined;
        if (!grabbed?.ok) throw new Error(grabbed?.error || "截图失败");
      }
      return base;
    } finally {
      for (const [element, visibility] of hidden) element.style.visibility = visibility;
      window.scrollTo(savedX, savedY);
      restore();
    }
  }

  function hideFixedElements(hidden: Array<[HTMLElement, string]>): void {
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node as HTMLElement;
      const position = getComputedStyle(element).position;
      if (position === "fixed" || position === "sticky") {
        hidden.push([element, element.style.visibility]);
        element.style.visibility = "hidden";
      }
    }
  }

  // 打开侧边栏并落在「选择」那一页（pick）。手势经消息转到后台后可能不算数，打不开时提示改用快捷键。
  function openSidepanel(): void {
    void chrome.runtime.sendMessage({ type: SIDEPANEL_OPEN_MESSAGE, view: "pick" }).then((response: PickResponse | undefined) => {
      if (!response?.ok) showToast("请按 Alt+Shift+S 或在扩展菜单里打开侧边栏", false);
    });
  }

  let toastTimer = 0;
  /** 右下角的提示。action 不带时，成功的提示上是“去侧边栏看”（「选择」页）；「观察」的提示带自己的按钮。 */
  function showToast(text: string, ok: boolean, action?: { label: string; run(): void }): void {
    toast.hidden = false;
    toast.classList.toggle("error", !ok);
    toast.innerHTML = ok
      ? `<span class="ok">${icon("check")}</span><span>${esc(text)}</span><button type="button" class="btn ghost xs" data-action="sidepanel">${esc(action?.label ?? "去侧边栏看")}</button>`
      : `<span>${esc(text)}</span>`;
    toast.querySelector("button")?.addEventListener("click", (event) => {
      if (!isTrustedClick(event)) return;
      if (action) action.run();
      else openSidepanel();
    });
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toast.hidden = true), 4000);
  }

  return { activate };
}

// ---------- 工具函数 ----------

function rectOf(element: Element): PickRect {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

function toPage(rect: PickRect): PickRect {
  return { x: rect.x + scrollX, y: rect.y + scrollY, width: rect.width, height: rect.height };
}

function describe(element: Element): string {
  return shortSelector(element.tagName, element.id, [...element.classList]);
}

function ownText(element: Element): string {
  let text = "";
  for (const node of element.childNodes) if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? "";
  return text.replace(/\s+/g, " ").trim();
}

function elementInfo(element: Element, withContext = false): PickElement {
  const computed = getComputedStyle(element);
  const style: PickComputedStyle = {};
  for (const property of PICK_STYLE_PROPERTIES) style[property] = computed.getPropertyValue(property);
  const text = ownText(element) || (["INPUT", "TEXTAREA"].includes(element.tagName) ? ((element as HTMLInputElement).value || (element as HTMLInputElement).placeholder) : "");
  const rect = rectOf(element);
  return {
    selector: describe(element),
    tag: element.tagName.toLowerCase(),
    text: text.slice(0, 120),
    rect: toPage(rect),
    styles: groupPickStyles(style, Boolean(text)),
    ...(withContext ? { context: elementContext(element) } : {})
  };
}

function ensureVisible(element: Element): void {
  const rect = element.getBoundingClientRect();
  if (rect.top < 0 || rect.left < 0 || rect.bottom > window.innerHeight || rect.right > window.innerWidth) {
    element.scrollIntoView({ block: "center", inline: "center" });
  }
}

function div(className: string, rect: PickRect): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  node.style.left = `${rect.x}px`;
  node.style.top = `${rect.y}px`;
  node.style.width = `${rect.width}px`;
  node.style.height = `${rect.height}px`;
  return node;
}

/** 等宽标签（`span.tag.p 58×22`）：先放进去量出大小再摆（positionLabel），摆好之前不显示。 */
function labelNode(text: string, rect: PickRect, tone: "" | "dark"): HTMLSpanElement {
  const node = document.createElement("span");
  node.className = `lab ${tone}`.trim();
  node.textContent = text;
  node.style.visibility = "hidden";
  node.dataset.rect = JSON.stringify(rect);
  return node;
}

function addLabel(layer: HTMLElement, text: string, rect: PickRect, tone: "" | "dark"): void {
  const node = labelNode(text, rect, tone);
  layer.append(node);
  positionLabel(node, rect);
}

/** 标签贴在元素上方，上面放不下放到下面（overlay-place.ts 的 placeLabel） */
function positionLabel(node: HTMLElement, rect: PickRect): void {
  const spot = placeLabel(rect, { width: node.offsetWidth, height: node.offsetHeight }, { width: innerWidth, height: innerHeight });
  node.style.left = `${spot.x}px`;
  node.style.top = `${spot.y}px`;
  node.style.visibility = "";
  delete node.dataset.rect;
}

/** 已经放进图层、还没摆的标签（boxModel 先建好节点再一起放进去） */
function positionPending(layer: HTMLElement): void {
  for (const node of layer.querySelectorAll<HTMLElement>(".lab[data-rect]")) positionLabel(node, JSON.parse(node.dataset.rect!) as PickRect);
}

/** Shift 加选的元素右上角的序号 */
function addCorner(layer: HTMLElement, text: string, rect: PickRect): void {
  const node = document.createElement("span");
  node.className = "badge-no";
  node.textContent = text;
  layer.append(node);
  const spot = placeCorner(rect, { width: node.offsetWidth, height: node.offsetHeight }, { width: innerWidth, height: innerHeight });
  node.style.left = `${spot.x}px`;
  node.style.top = `${spot.y}px`;
}

function inflateBy(rect: PickRect, by: number): PickRect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + by * 2, height: rect.height + by * 2 };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
