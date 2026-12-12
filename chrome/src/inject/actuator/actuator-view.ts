import { applyTextRedactions, jsonTextRedactions, plainTextRedactions, type TextRedaction } from "../../shared/recording/page-redaction.ts";
import { REDACTED } from "../../shared/recording/recording.ts";
import { composedParent, shadowOf } from "./actuator-tree.ts";
import { matchesAnyHost } from "../../shared/host-patterns.ts";
import { protectedElement } from "./actuator-dom.ts";

/** 共用结构化遮盖和节点映射；正文按可访问内容过滤，截图按实际渲染过滤，原页面不改。 */
export function pageView(root: HTMLElement, purpose: "read" | "capture" = "read", sites: string[] = []): { text: (el?: Element) => string; hidden: Set<HTMLElement> } {
  const originals: Element[] = []; const clones: Element[] = [];
  const copies = new Map<Element, Element>(); const sources = new Map<Element, Element>();
  // cloneNode 不复制 shadow tree。展开各 root 并保留双向映射，遮盖仍落到原节点。
  function clone(node: Node): Node {
    if (!(node instanceof Element)) return node.cloneNode(true);
    const copy = node.cloneNode(false) as Element;
    originals.push(node); clones.push(copy); copies.set(node, copy); sources.set(copy, node);
    const children = node instanceof HTMLSlotElement ? (node.assignedNodes().length ? node.assignedNodes() : [...node.childNodes])
      : [...(shadowOf(node) ?? node).childNodes];
    for (const child of children) copy.append(clone(child));
    return copy;
  }
  const copy = clone(root) as HTMLElement;
  // 可见行号等 aria-hidden 文本可能破坏截图视图的 JSON 结构。两路都映射回原节点后取并集，
  // 保留正文识别出的跨行父值，同时覆盖属性隐藏但仍实际渲染的独立配置。
  const hidden = purpose === "capture" ? pageView(root).hidden : new Set<HTMLElement>();
  for (let i = 0; i < originals.length; i++) {
    const el = originals[i]!; const clone = clones[i]!;
    const style = getComputedStyle(el);
    // display: contents 没有自己的布局盒，可见后代仍须留在视图里，逐节点过滤和遮盖。
    const rendered = el.getClientRects().length > 0 || style.display === "contents";
    // hidden 可被 CSS 覆盖，aria-hidden 只影响可访问性；截图仍须遮盖这些容器里实际显示的配置。
    let excluded = false;
    if (purpose === "read") for (let parent: Element | null = el; parent; parent = composedParent(parent)) {
      if (parent.matches('[hidden],[aria-hidden="true"]')) { excluded = true; break; }
    }
    if (!rendered || style.visibility === "hidden" || excluded || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) || el.tagName.toLowerCase().startsWith("omem-")) clone.remove();
    else if (protectedElement(el)) { clone.textContent = REDACTED; hidden.add(el as HTMLElement); }
    else if (el instanceof HTMLIFrameElement) {
      clone.textContent = "";
      // 名单内框架由自己的执行器遮盖；名单外框架整块隐藏，避免截图泄漏不可读取的内容。
      if (purpose === "capture" && !matchesAnyHost(sites, el.src)) hidden.add(el);
    }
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
        // 敏感父值可横跨多个高亮节点；只隐藏覆盖了文字的原节点。
        // 行间换行常直属 pre，隐藏它的父容器会连普通字段一起藏掉。
        if (local.some(edit => /\S/.test(node.data.slice(edit.start, edit.end)))) hidden.add(sources.get(node.parentElement!)! as HTMLElement);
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
