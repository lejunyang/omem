import { accessibleName, cssPath } from "../../shared/pick/element-context.ts";
import { locateCandidates, type ActuatorCandidate } from "../../shared/actuator/actuator.ts";
import type { ActuatorLocator } from "../../shared/bridge/bridge-protocol.ts";
import { isSensitiveField, REDACTED } from "../../shared/recording/recording.ts";
import { redactPageText } from "../../shared/bridge/bridge-results.ts";
import { composedParent, queryDeep, treeElements } from "./actuator-tree.ts";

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
  if (!element.getClientRects().length || getComputedStyle(element).visibility === "hidden") return false;
  for (let el: Element | null = element; el; el = composedParent(el)) if (el.matches('[hidden],[aria-hidden="true"]')) return false;
  return true;
}
/** 执行器路径保留完整宿主链，不改变「选择」既有的短路径输出。 */
export function actuatorCssPath(element: Element): string {
  let local = cssPath(element, 100).replace(/^…\s*>\s*/, "");
  const root = element.getRootNode();
  if (root instanceof ShadowRoot) {
    let top = element; while (top.parentElement) top = top.parentElement;
    const peers = [...root.children].filter(el => el.tagName === top.tagName);
    const parts = local.split(" > ");
    if (peers.length > 1 && !/#|data-testid=|:nth-of-type/.test(parts[0]!)) parts[0] += `:nth-of-type(${peers.indexOf(top) + 1})`;
    local = parts.join(" > ");
  }
  return root instanceof ShadowRoot ? `${actuatorCssPath(root.host)} >>> ${local}` : local;
}
export function protectedElement(element: Element): boolean {
  return isSensitiveField({ type: element.getAttribute("type"), autocomplete: element.getAttribute("autocomplete"), name: element.getAttribute("name"), id: element.id,
    label: element.getAttribute("aria-label"), placeholder: element.getAttribute("placeholder") });
}
export function candidate(element: Element): ActuatorCandidate {
  // 和「选择」共用可访问名、CSS 路径；原生 label / aria-labelledby 补足输入框名称。
  const labels = (element as HTMLInputElement).labels;
  const root = element.getRootNode() as Document | ShadowRoot;
  const labelledBy = element.getAttribute("aria-labelledby")?.split(/\s+/).map(id => root.getElementById(id)?.textContent ?? "").join(" ");
  return { role: roleOf(element), name: redactPageText((labelledBy || (labels?.length ? [...labels].map(l => l.textContent).join(" ") : accessibleName(element))).trim().slice(0, 160)),
    text: protectedElement(element) ? REDACTED : redactPageText(element instanceof HTMLElement ? element.innerText : element.textContent ?? "").slice(0, 500), css: actuatorCssPath(element) };
}
export function locate(root: Document, locator: ActuatorLocator) {
  const elements = treeElements(root).filter(visible);
  // 文本定位只保留最内层的文本容器，避免按钮和它的所有祖先一起命中。
  const rows = elements.map(el => ({ ...candidate(el), text: [...el.children].some(child => visible(child) && child.textContent?.trim() === el.textContent?.trim()) ? "" : candidate(el).text }));
  let selected: Element[] = [];
  if (locator.css) selected = queryDeep(root, locator.css);
  const result = locateCandidates(rows, locator, elements.flatMap((el, i) => selected.includes(el) ? [i] : []));
  return result.reason ? result : { ...result, element: elements[result.index]! };
}
