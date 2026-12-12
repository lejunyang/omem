/** closed root 只在扩展隔离世界用 Chrome 的 DOM API；其他环境退回 open root。 */
export function shadowOf(element: Element): ShadowRoot | null {
  return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(element as HTMLElement) ?? element.shadowRoot;
}
export function composedParent(element: Element): Element | null {
  return element.parentElement ?? (element.getRootNode() instanceof ShadowRoot ? (element.getRootNode() as ShadowRoot).host : null);
}
/** 所有 root 合计最多一万个元素，且不进入扩展浮层和非正文子树。 */
export function treeElements(root: Document | ShadowRoot | Element, limit = 10_000): Element[] {
  const elements: Element[] = [];
  const stack = [...root.children].reverse();
  while (stack.length && elements.length < limit) {
    const el = stack.pop()!;
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || el.tagName.toLowerCase().startsWith("omem-")) continue;
    elements.push(el);
    stack.push(...[...el.children, ...(shadowOf(el)?.children ?? [])].reverse());
  }
  return elements;
}
/** 不拆引号和属性值里的 >>>，使普通 CSS 仍保持原语义。 */
export function splitShadowSelector(css: string): string[] {
  const parts: string[] = []; let start = 0; let quote = ""; let brackets = 0;
  for (let i = 0; i < css.length; i++) {
    const char = css[i]!;
    if (char === "\\") { i++; continue; }
    if (quote) { if (char === quote) quote = ""; continue; }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === "[" || char === "(") brackets++;
    if (char === "]" || char === ")") brackets--;
    if (!brackets && css.slice(i, i + 3) === ">>>") { parts.push(css.slice(start, i).trim()); start = i + 3; i += 2; }
  }
  parts.push(css.slice(start).trim()); return parts;
}
/** 每个 root 独立匹配 CSS；显式路径只进入前一段命中的宿主。 */
export function queryDeep(root: Document | ShadowRoot | Element, css: string): Element[] {
  const elements = treeElements(root);
  const available = new Set(elements);
  const roots = new Set<Document | ShadowRoot | Element>([root]);
  for (const el of elements) { const shadow = shadowOf(el); if (shadow) roots.add(shadow); }
  const parts = splitShadowSelector(css.replace(/^…\s*>\s*/, ""));
  let selected: Element[] = [];
  try {
    for (let i = 0; i < parts.length; i++) {
      selected = [...roots].flatMap(r => [...r.querySelectorAll(parts[i]!)]).filter(el => available.has(el)).slice(0, 10_000);
      roots.clear(); for (const el of selected) { const shadow = shadowOf(el); if (shadow) roots.add(shadow); }
    }
  } catch { return []; }
  return [...new Set(selected)];
}
