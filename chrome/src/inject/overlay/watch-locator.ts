import { accessibleName } from "../../shared/pick/element-context.ts";
import type { WatchLocator } from "../../shared/watch/watch-task.ts";
import { nearestHeading } from "../actuator/dom-context.ts";

const ROLE_BY_TAG: Record<string, string> = {
  BUTTON: "button", A: "link", TEXTAREA: "textbox", SELECT: "combobox", IMG: "img", SUMMARY: "button",
  DIALOG: "dialog", OUTPUT: "status", TR: "row", TABLE: "table", LI: "listitem"
};

function roleOf(element: Element): string {
  return element.getAttribute("role") || ROLE_BY_TAG[element.tagName] || element.tagName.toLowerCase();
}

function sameAnchor(actual: string, expected: string): boolean {
  return actual.replace(/\s+/g, " ").trim() === expected.replace(/\s+/g, " ").trim();
}

function selects(root: Document, css: string): Element[] {
  try {
    // 「选择」用 “… >” 表示长路径中省去的祖先，这几个字不属于 CSS。
    return Array.from(root.querySelectorAll(css.replace(/^…\s*>\s*/, "")));
  } catch {
    return [];
  }
}

/** 唯一路径允许正文变化；显式名称和标题可识别路径落到了另一块内容。其余情况必须收窄到唯一元素。 */
export function locateWatchElement(root: Document, locator: WatchLocator): Element | undefined {
  const candidates = selects(root, locator.css);
  const roleMatches = (element: Element) => !locator.role || sameAnchor(roleOf(element), locator.role);
  const headingMatches = (element: Element) => !locator.heading || sameAnchor(nearestHeading(element), locator.heading);
  const [exact] = candidates;
  if (candidates.length === 1 && roleMatches(exact) && headingMatches(exact)) {
    const explicitName = exact.getAttribute("aria-label") || exact.getAttribute("alt") || exact.getAttribute("title");
    if (!explicitName || !locator.name || sameAnchor(accessibleName(exact), locator.name)) return exact;
  }

  const narrow = (elements: Element[]) => elements
    .filter((element) => roleMatches(element) && (!locator.name || sameAnchor(accessibleName(element), locator.name)))
    .filter(headingMatches);
  const matches = narrow(candidates);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1 || !locator.name) return;
  const fallback = narrow(selects(root, "*"));
  return fallback.length === 1 ? fallback[0] : undefined;
}
