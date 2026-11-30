import { accessibleName, cssPath } from "../shared/element-context.ts";
import { locateCandidates, type ActuatorCandidate } from "../shared/actuator.ts";
import type { ActuatorLocator } from "../shared/bridge-protocol.ts";
import { isSensitiveField, REDACTED } from "../shared/recording.ts";
import { redactJsonText, redactPageText } from "../shared/bridge-results.ts";

const roles: Record<string, string> = { BUTTON: "button", A: "link", TEXTAREA: "textbox", SELECT: "combobox", IMG: "img", SUMMARY: "button", DIALOG: "dialog", TABLE: "table", TR: "row", LI: "listitem" };
export function roleOf(element: Element): string {
  if (element.getAttribute("role")) return element.getAttribute("role")!;
  if (element.tagName === "INPUT") {
    const type = element.getAttribute("type") ?? "text";
    return ({ checkbox: "checkbox", radio: "radio", submit: "button", button: "button", range: "slider", number: "spinbutton" } as Record<string, string>)[type] ?? "textbox";
  }
  return roles[element.tagName] ?? element.tagName.toLowerCase();
}
export function visible(element: Element): boolean {
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden" && !element.closest('[hidden],[aria-hidden="true"]');
}
export function protectedElement(element: Element): boolean {
  return isSensitiveField({ type: element.getAttribute("type"), autocomplete: element.getAttribute("autocomplete"), name: element.getAttribute("name"), id: element.id,
    label: element.getAttribute("aria-label"), placeholder: element.getAttribute("placeholder") });
}
export function candidate(element: Element): ActuatorCandidate {
  // 和「选择」共用可访问名、CSS 路径；原生 label / aria-labelledby 补足输入框名称。
  const labels = (element as HTMLInputElement).labels;
  const labelledBy = element.getAttribute("aria-labelledby")?.split(/\s+/).map(id => element.ownerDocument.getElementById(id)?.textContent ?? "").join(" ");
  return { role: roleOf(element), name: redactPageText((labelledBy || (labels?.length ? [...labels].map(l => l.textContent).join(" ") : accessibleName(element))).trim().slice(0, 160)),
    text: protectedElement(element) ? REDACTED : redactPageText(element instanceof HTMLElement ? element.innerText : element.textContent ?? "").slice(0, 500), css: cssPath(element).replace(/^…\s*>\s*/, "") };
}
export function locate(root: Document, locator: ActuatorLocator) {
  const elements = [...root.querySelectorAll("*")].filter(el => !el.closest('script,style,noscript') && !el.tagName.toLowerCase().startsWith("omem-") && visible(el)).slice(0, 10_000);
  // 文本定位只保留最内层的文本容器，避免按钮和它的所有祖先一起命中。
  const rows = elements.map(el => ({ ...candidate(el), text: [...el.children].some(child => visible(child) && child.textContent?.trim() === el.textContent?.trim()) ? "" : candidate(el).text }));
  let selected: Element[] = [];
  if (locator.css) try { selected = [...root.querySelectorAll(locator.css.replace(/^…\s*>\s*/, ""))]; } catch { /* 无效 CSS 按找不到返回。 */ }
  const result = locateCandidates(rows, locator, elements.flatMap((el, i) => selected.includes(el) ? [i] : []));
  return result.reason ? result : { ...result, element: elements[result.index]! };
}
/** 不读输入值；可见正文中的受保护节点通过克隆遮盖，原页面保持原样。 */
export function pageText(root: HTMLElement): string {
  const copy = root.cloneNode(true) as HTMLElement;
  const originals = [root, ...root.querySelectorAll("*")];
  const clones = [copy, ...copy.querySelectorAll("*")];
  for (let i = 0; i < originals.length; i++) {
    const el = originals[i]!; const clone = clones[i]!;
    if (!visible(el) || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || el.tagName.toLowerCase().startsWith("omem-")) clone.remove();
    else if (protectedElement(el)) clone.textContent = REDACTED;
    else if (["INPUT", "TEXTAREA"].includes(el.tagName)) clone.textContent = "";
    else if (/^(DIV|P|SECTION|ARTICLE|LI|TR|H[1-6])$/.test(el.tagName)) clone.prepend("\n");
  }
  // 先处理独立配置块，再合并整页文字；标题或旁边的说明不能让完整 JSON 退回单值文本替换。
  // 从内向外处理，支持带语法高亮子节点的配置，原页面和输入值都不修改。
  for (const clone of [copy, ...copy.querySelectorAll("*")].reverse()) {
    const safe = redactJsonText(clone.textContent ?? "");
    if (safe !== undefined) clone.textContent = safe;
  }
  return redactPageText(copy.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n").trim();
}
