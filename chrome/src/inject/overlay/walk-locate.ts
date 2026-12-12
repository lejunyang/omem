// 按页面快照里的选择器在页面上找回元素（走查清单点一条问题时用，inject/walk-marks.ts）。
// 采集脚本（仓库 src/loops/uidesign/probe/collect.ts 的 selectorOf）给的选择器：同一个文档或 Shadow root 里的一段
// 用 “ > ” 连，跨进 Shadow DOM 或同源 iframe 时用 “ >>> ” 分段，每段从锚点（唯一 id、data-testid）或顶上的元素起。
// 所以逐段找：第一段在 document 里找，下一段在上一段找到的元素的 shadowRoot（开着的）或 iframe 的文档里找。
// 找不到（元素被换掉、页面变了、关着的 Shadow root、跨域 iframe）返回 null，不猜。

/** 找元素时只用到的几样：querySelector，元素上的 shadowRoot 和 iframe 的 contentDocument。 */
interface Scope {
  querySelector(selectors: string): Element | null;
}

export function locateProbeElement(doc: Scope, sel: string): Element | null {
  const parts = sel.split(" >>> ").map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return null;
  let scope: Scope | null = doc;
  let found: Element | null = null;
  for (let i = 0; i < parts.length; i++) {
    if (!scope) return null;
    try {
      found = scope.querySelector(parts[i]);
    } catch {
      return null; // 选择器写法这个浏览器不认（不会发生在采集脚本给的上，防一手）
    }
    if (!found) return null;
    if (i === parts.length - 1) break;
    scope = innerScope(found);
  }
  return found;
}

/** 元素里面的下一层：开着的 Shadow root，或同源 iframe 的文档；都没有（或跨域读不了）时 null。 */
function innerScope(element: Element): Scope | null {
  const shadow = (element as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
  if (shadow) return shadow;
  try {
    return (element as Element & { contentDocument?: Document | null }).contentDocument ?? null;
  } catch {
    return null;
  }
}
