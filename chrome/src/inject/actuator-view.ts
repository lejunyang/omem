import { applyTextRedactions, jsonTextRedactions, plainTextRedactions, type TextRedaction } from "../shared/page-redaction.ts";
import { REDACTED } from "../shared/recording.ts";
import { protectedElement } from "./actuator-dom.ts";

/** 正文、选择器和截图共用一次遮盖视图；克隆保留节点对应关系，原页面不改。 */
export function pageView(root: HTMLElement) {
  const copy = root.cloneNode(true) as HTMLElement;
  const originals = [root, ...root.querySelectorAll("*")];
  const clones = [copy, ...copy.querySelectorAll("*")];
  const copies = new Map(originals.map((el, i) => [el, clones[i]!]));
  const sources = new Map(clones.map((el, i) => [el, originals[i]!]));
  const hidden = new Set<HTMLElement>();
  for (let i = 0; i < originals.length; i++) {
    const el = originals[i]!; const clone = clones[i]!;
    const style = getComputedStyle(el);
    // display: contents 没有自己的布局盒，可见后代仍须留在视图里，逐节点过滤和遮盖。
    const rendered = el.getClientRects().length > 0 || style.display === "contents";
    if (!rendered || style.visibility === "hidden" || el.closest('[hidden],[aria-hidden="true"]') || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || el.tagName.toLowerCase().startsWith("omem-")) clone.remove();
    else if (protectedElement(el)) { clone.textContent = REDACTED; hidden.add(el as HTMLElement); }
    else if (el.tagName === "IFRAME") { clone.textContent = ""; hidden.add(el as HTMLElement); }
    else if (["INPUT", "TEXTAREA"].includes(el.tagName)) clone.textContent = "";
    else if (/^(DIV|P|SECTION|ARTICLE|LI|TR|H[1-6])$/.test(el.tagName)) clone.prepend("\n");
  }
  function textNodes(el: Element): Text[] {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
    return nodes;
  }
  function replace(nodes: Text[], edits: TextRedaction[]) {
    let offset = 0; let firstEdit = 0;
    for (const node of nodes) {
      const end = offset + node.data.length;
      while (firstEdit < edits.length && edits[firstEdit]!.end <= offset) firstEdit++;
      const local: TextRedaction[] = [];
      for (let i = firstEdit; i < edits.length && edits[i]!.start < end; i++) {
        const edit = edits[i]!;
        local.push({ start: Math.max(0, edit.start - offset), end: Math.min(end, edit.end) - offset,
          text: edit.start >= offset ? edit.text : "" });
      }
      if (local.length) {
        // 敏感父值可横跨多个高亮节点；每个被覆盖的原节点都要在截图中隐藏。
        hidden.add(sources.get(node.parentElement!)! as HTMLElement);
        node.data = applyTextRedactions(node.data, local);
      }
      offset = end;
    }
  }
  function redact(el: Element) {
    const edits = jsonTextRedactions(el.textContent ?? "");
    if (edits !== undefined) { replace(textNodes(el), edits); return; }
    for (const child of el.children) redact(child);
  }
  // 从外向内识别完整 JSON，避免先遮盖子对象后丢掉它所在的敏感父字段。
  redact(copy);
  replace(textNodes(copy), plainTextRedactions(copy.textContent ?? ""));
  const text = (el: Element = root) => {
    const clone = copies.get(el);
    if (!clone || (clone !== copy && !copy.contains(clone))) return "";
    return (clone.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\n\s*\n/g, "\n").trim();
  };
  return { text, hidden };
}

/** 现场摘要同样先处理完整配置，之后才分页。 */
export function pageText(root: HTMLElement): string { return pageView(root).text(); }
