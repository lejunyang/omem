import { dragEnds, pointerAction, pointTarget, scrollAction } from "./actuator/actuator-actions.ts";
import { center } from "./actuator/actuator-events.ts";
import { decodeUploadFiles, fileTransfer, inputFiles, type UploadFileData } from "../shared/actuator/upload-files.ts";
import { dropFiles } from "./actuator/actuator-events.ts";
import type { ActuatorStep } from "../shared/bridge/bridge-protocol.ts";
import { LOGIN_RULES, loginReason } from "../shared/actuator/actuator.ts";
import type { DomCommand, DomReply } from "../shared/actuator/actuator-messages.ts";
import { matchesAnyHost } from "../shared/host-patterns.ts";
import { paginateBrowserText } from "../shared/bridge/bridge-results.ts";
import { queryDeep } from "./actuator/actuator-tree.ts";
import { candidate, locate, visible } from "./actuator/actuator-dom.ts";
import { pageText, pageView } from "./actuator/actuator-view.ts";
import { createOverlay, highlightElement, type FollowHandle } from "./overlay/overlay-kit.ts";

const target = globalThis as typeof globalThis & { __omemActuator?: (command: DomCommand, sites: string[], expectedUrl: string, expiresAt: number, scopeUrl?: string) => Promise<DomReply> };
if (!target.__omemActuator) {
  const overlay = createOverlay({ name: "omem-actuator" });
  let mark: FollowHandle | undefined;
  let restoreCapture: (() => void) | undefined;
  const highlight = (element: Element, text: string) => { mark?.destroy(); mark = highlightElement(overlay, element, text); };
  function login() {
    const matches = LOGIN_RULES.map(rule => ({ rule, element: queryDeep(document, rule.selector).find(visible) }));
    const found = matches.find(item => item.element);
    if (!found?.element) return;
    const reason = loginReason({ visibleRules: [found.rule.id], url: location.href, sites: [] })!;
    highlight(found.element, `等本人处理：${reason}`);
    return { reason, css: candidate(found.element).css };
  }
  function extract(selectors: Record<string, string>, view = pageView(document.body)) {
    return Object.fromEntries(Object.entries(selectors).slice(0, 50).map(([key, css]) => [key,
      queryDeep(document, css).filter(visible).slice(0, 100).map(el => view.text(el).slice(0, 2000))]));
  }
  function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    // 绕过 React 安装的实例 setter，让原生值变化被它的 input 跟踪器发现；Vue 同时收到 input 和 change。
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: value }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function pressKey(element: HTMLElement, value: string) {
    const parts = value.split("+"); const key = parts.pop()!;
    const modifiers = { ctrlKey: parts.includes("Control"), metaKey: parts.includes("Meta"), shiftKey: parts.includes("Shift"), altKey: parts.includes("Alt") };
    element.focus();
    const proceed = element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers }));
    if (proceed) {
      element.dispatchEvent(new KeyboardEvent("keypress", { key, bubbles: true, cancelable: true, ...modifiers }));
      if (key === "Enter") {
        if (element instanceof HTMLInputElement && element.form) element.form.requestSubmit();
        else if (element instanceof HTMLButtonElement || element instanceof HTMLAnchorElement) element.click();
      } else if (key === "Tab") {
        const focusable = queryDeep(document, 'a[href],button,input,textarea,select,[tabindex="0"]').filter(visible) as HTMLElement[];
        focusable[(focusable.indexOf(element) + (modifiers.shiftKey ? -1 : 1) + focusable.length) % focusable.length]?.focus();
      } else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        if ((modifiers.ctrlKey || modifiers.metaKey) && key.toLowerCase() === "a") element.select();
        else if (!modifiers.ctrlKey && !modifiers.metaKey && ["Backspace", "Delete"].includes(key)) {
          const start = element.selectionStart ?? element.value.length; const end = element.selectionEnd ?? start;
          setValue(element, element.value.slice(0, start === end && key === "Backspace" ? Math.max(0, start - 1) : start) + element.value.slice(start === end && key === "Delete" ? end + 1 : end));
        }
      }
    }
    element.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, ...modifiers }));
  }
  /**
   * CDP 可信输入：元素已滚进视野、高亮过，这里只给坐标或把焦点放好，事件由后台用 Input.* 发（isTrusted 为真）。
   * 填写先选中旧内容，后台用 insertText 覆盖；按键只聚焦。不在这几种动作里的返回 undefined，照旧派合成事件。
   */
  function aimAt(input: ActuatorStep, el: HTMLElement): DomReply | undefined {
    const from = input.point ?? center(el);
    if (["click", "hover", "double_click", "right_click"].includes(input.action)) return { ok: true, aim: { from }, ...(input.point && { data: { hit: candidate(el) } }) };
    if (input.action === "drag") {
      const ends = dragEnds(input, el);
      return "reply" in ends ? ends.reply : { ok: true, aim: { from, to: ends.to }, data: { from, to: ends.to, target: candidate(ends.end) } };
    }
    if (input.action === "press_key") { el.focus(); return { ok: true, aim: { focus: true } }; }
    if (input.action === "fill") {
      el.focus();
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
      else if (el.isContentEditable) { const range = document.createRange(); range.selectNodeContents(el); const sel = getSelection(); sel?.removeAllRanges(); sel?.addRange(range); }
      else return { ok: false, reason: "unsupported", error: "元素不是可填写的输入框" };
      return { ok: true, aim: { focus: true } };
    }
  }
  async function step(input: ActuatorStep, expiresAt: number, uploadFiles?: UploadFileData[], aim = false): Promise<DomReply> {
    if (input.action === "extract") return { ok: true, data: extract(input.extract ?? {}) };
    if (input.action === "scroll" && !input.locator) return scrollAction(input);
    const hit = input.point ? pointTarget(input) : undefined;
    if (hit?.reply) return hit.reply;
    const found = hit?.element ? { element: hit.element, reason: undefined } : locate(document, input.locator ?? {});
    if (found.reason) return { ok: false, reason: found.reason, candidates: found.candidates, error: found.reason === "ambiguous" ? "对上多个元素，请收窄定位" : "找不到要操作的元素" };
    const el = found.element;
    if (el instanceof HTMLIFrameElement)
      return { ok: false, reason: "unsupported", error: "定位到的是一个 iframe，请定位框架里面的元素" };
    if (!(el instanceof HTMLElement)) return { ok: false, reason: "unsupported", error: "这个元素不支持内容脚本操作" };
    if (el.matches(":disabled,[aria-disabled=true]")) return { ok: false, reason: "disabled", error: "元素当前不可操作" };
    highlight(el, input.description ?? input.action);
    if (input.action === "scroll") return scrollAction(input, el);
    if (!input.point) el.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (input.action === "upload") {
      const files = decodeUploadFiles(uploadFiles);
      if (el instanceof HTMLInputElement && el.type === "file") inputFiles(el, files);
      else dropFiles(el, fileTransfer(files));
      return { ok: true, data: { files: files.map(f => ({ name: f.name, type: f.type, size: f.size })) } };
    }
    if (aim) { const aimed = aimAt(input, el); if (aimed) return aimed; }
    const pointer = await pointerAction(input, el, expiresAt);
    if (pointer) return pointer;
    if (input.action === "fill") {
      el.focus();
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) setValue(el, input.value ?? "");
      else if (el.isContentEditable) { el.textContent = input.value ?? ""; el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: input.value })); el.dispatchEvent(new Event("change", { bubbles: true })); }
      else return { ok: false, reason: "unsupported", error: "元素不是可填写的输入框" };
    } else if (input.action === "select_option") {
      if (!(el instanceof HTMLSelectElement)) return { ok: false, reason: "unsupported", error: "请定位原生下拉框，定制下拉框用点击步骤" };
      const options = [...el.options].filter(o => o.value === input.value || o.label === input.value);
      if (options.length !== 1) return { ok: false, reason: options.length ? "ambiguous" : "missing", error: "下拉选项不唯一或不存在",
        candidates: options.slice(0, 20).map(candidate) };
      setValue(el, options[0]!.value);
    } else if (input.action === "press_key") pressKey(el, input.value ?? "Enter");
    else if (input.action !== "wait_for") return { ok: false, reason: "unsupported", error: "内容脚本不支持这一步" };
    return { ok: true };
  }
  target.__omemActuator = async (command, sites, expectedUrl, expiresAt, scopeUrl = expectedUrl) => {
    try {
      if (command.kind === "clear") { mark?.destroy(); overlay.unmount(); return { ok: true }; }
      if (command.kind === "capture-restore") { restoreCapture?.(); restoreCapture = undefined; return { ok: true }; }
      if (Date.now() >= expiresAt) return { ok: false, reason: "timeout", error: "步骤已超时，未执行" };
      // about 文档没有主机；后台从真实父框架链核对范围，当前文档地址仍须与 expectedUrl 相同。
      const accessUrl = /^about:(blank|srcdoc)(?:[?#]|$)/.test(location.href) ? scopeUrl : location.href;
      if (!matchesAnyHost(sites, accessUrl)) return { ok: false, reason: "site", error: "当前页面不在允许助手使用的站点名单里" };
      if (location.href !== expectedUrl) return { ok: false, reason: "navigation", error: "页面在操作前已跳转，请重新读取" };
      if (command.kind === "capture-hide") {
        const originals: { el: HTMLElement; value: string; priority: string }[] = [];
        for (const el of pageView(document.body, "capture", sites).hidden) {
          originals.push({ el, value: el.style.getPropertyValue("visibility"), priority: el.style.getPropertyPriority("visibility") });
          el.style.setProperty("visibility", "hidden", "important");
        }
        const restore = await overlay.hideForCapture();
        restoreCapture = () => { restore(); for (const { el, value, priority } of originals) el.style.setProperty("visibility", value, priority); };
        return { ok: true, viewport: { width: innerWidth, height: innerHeight, devicePixelRatio } };
      }
      // 现场读取只取遮盖后的正文，登录框出现时仍须能把现场交回，绝不触发页面动作。
      if (command.kind === "scene") return { ok: true, ...paginateBrowserText(pageText(document.body), 0, 4000) };
      const blocked = login();
      if (blocked) return { ok: false, reason: "login", login: blocked, error: blocked.reason };
      if (command.kind === "inspect") return { ok: true };
      if (command.kind === "read") {
        const view = pageView(document.body);
        const text = view.text();
        const page = paginateBrowserText(text, command.start, command.limit);
        return { ok: true, ...page, textLength: text.length, ...(command.selectors && { data: extract(command.selectors, view) }) };
      }
      if (command.kind === "locate") {
        if ((command.step.action === "scroll" || command.step.action === "upload") && !command.step.locator && !command.step.point) return { ok: true };
        const hit = command.step.point ? pointTarget(command.step) : undefined;
        if (hit?.reply) return hit.reply;
        if (hit?.element) return { ok: true, candidates: [candidate(hit.element)], rank: 0 };
        const found = locate(document, command.step.locator ?? {});
        return found.reason ? { ok: false, reason: found.reason, candidates: found.candidates, rank: found.rank }
          : { ok: true, candidates: [candidate(found.element)], rank: found.rank };
      }
      return step(command.step, expiresAt, command.uploadFiles, command.aim === true);
    } catch (error) { return { ok: false, error: (error as Error).message, reason: "page" }; }
  };
}
