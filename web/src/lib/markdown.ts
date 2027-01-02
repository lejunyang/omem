import { authUrl } from "../api";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import jsonLang from "highlight.js/lib/languages/json";
import markdownLang from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yamlLang from "highlight.js/lib/languages/yaml";
import { Marked } from "marked";
import { docBlocks } from "./doc-layout";
import { unblock } from "./plain";
import { knowledgeTarget, legacyReferences } from "./wiki-references";
import type { PageBase } from "../../../src/context/shared/addresses/address.ts";

export { plainLine } from "./plain";

for (const [name, lang] of Object.entries({ bash, css, diff, go, java, javascript, json: jsonLang, markdown: markdownLang, python, rust, sql, typescript, xml, yaml: yamlLang }))
  hljs.registerLanguage(name, lang);
hljs.registerAliases(["ts", "tsx", "vue"], { languageName: "typescript" });
hljs.registerAliases(["js", "jsx", "mjs"], { languageName: "javascript" });
hljs.registerAliases(["sh", "shell", "zsh", "powershell", "ps1"], { languageName: "bash" });
hljs.registerAliases(["html"], { languageName: "xml" });
hljs.registerAliases(["py"], { languageName: "python" });
hljs.registerAliases(["yml", "toml"], { languageName: "yaml" });

export function highlight(code: string, lang?: string) {
  const l = lang && hljs.getLanguage(lang) ? lang : undefined;
  try {
    return l ? hljs.highlight(code, { language: l }).value : escapeHtml(code);
  } catch {
    return escapeHtml(code);
  }
}

export function languageOf(path: string) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = { ts: "typescript", tsx: "typescript", mts: "typescript", vue: "typescript", js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", py: "python", go: "go", rs: "rust", java: "java", kt: "java", json: "json", md: "markdown", yml: "yaml", yaml: "yaml", toml: "yaml", css: "css", scss: "css", html: "xml", xml: "xml", sh: "bash", sql: "sql" };
  return map[ext];
}

export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function decoded(value: string) {
  try { return decodeURIComponent(value); } catch { return ""; }
}

const marked = new Marked({ gfm: true, breaks: false });
marked.use({
  renderer: {
    code({ text, lang }) {
      const language = (lang ?? "").trim().split(/\s+/)[0];
      // The source rides in the attribute URI-encoded: DOMPurify drops attribute values containing "-->" (every flowchart has one).
      if (language === "mermaid") return `<div class="mermaid-box" data-mermaid="${encodeURIComponent(text)}"><pre>${escapeHtml(text)}</pre></div>`;
      // A chart's data (metric_read chart=true, a report): drawn by renderCharts, the data shown until then.
      if (language === "chart") return `<div class="chart-box" data-chart="${encodeURIComponent(text)}"><pre>${escapeHtml(text)}</pre></div>`;
      return `<pre><code class="hljs${language ? " language-" + escapeHtml(language) : ""}">${highlight(text, language)}</code></pre>`;
    },
    image({ href, title, text }) {
      // Run artifacts are served by their key (a capability), so a finding or summary can show a trial's screenshot.
      const src = href.startsWith("omem-file:") ? `/api/files/${encodeURIComponent(href.slice(10))}` : /^https?:/i.test(href) || /^\/api\/files\/[\w.-]+$/.test(href) || /^\/api\/artifacts\/[\w-]+\.[\w-]+\/[^\s?#]+$/.test(href) ? href : "";
      if (!src) return escapeHtml(text);
      const url = escapeHtml(src.startsWith("/api/") ? authUrl(src) : src);
      if (/\.(mp4|mov|webm)$/i.test(src)) return `<video src="${url}" controls preload="metadata" title="${escapeHtml(text)}"></video>`;
      return `<img src="${url}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ""} loading="lazy" />`;
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      const t = title ? ` title="${escapeHtml(title)}"` : "";
      const link = knowledgeTarget(href, (this.options as { wiki?: PageBase }).wiki);
      if (link === null) return `<span title="引用路径无效">${inner || "无效引用"}</span>`;
      if (link) {
        const { target } = link;
        const label = inner || escapeHtml(target.path);
        const attr = `data-omem="${escapeHtml(link.href)}"${t || ` title="${escapeHtml(link.href)}"`}`;
        return target.kind === "wiki"
          ? `<a class="wikilink" href="#" data-wiki="${escapeHtml(target.space + ":" + target.path)}" ${attr}>${label}</a>`
          : `<a class="cite doc" href="#" ${attr}>${label}</a>`;
      }
      let m: RegExpExecArray | null;
      if ((m = /^src:([^#\s]+)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(href))) {
        if (!decoded(m[1])) return inner;
        const label = inner.replace(/<[^>]+>/g, "") || "原文";
        return `<a class="cite" href="#" data-cite="source" data-ref="${escapeHtml(decoded(m[1]))}"${m[2] ? ` data-from="${m[2]}" data-to="${m[3] ?? m[2]}"` : ""}${t}>${escapeHtml(label)}</a>`;
      }
      if ((m = /^mem:(\S+)$/.exec(href))) return `<a class="cite mem" href="#" data-cite="memory" data-ref="${escapeHtml(m[1])}"${t}>${inner || "记忆"}</a>`;
      if ((m = /^msg:(\S+)$/.exec(href))) return `<a class="cite mem" href="#" data-cite="message" data-ref="${escapeHtml(m[1])}"${t}>${inner || "消息"}</a>`;
      if ((m = /^wiki:(\S+)$/.exec(href))) return !decoded(m[1]) ? inner : `<a class="wikilink" href="#" data-wiki="${escapeHtml(decoded(m[1]))}"${t}>${inner}</a>`;
      if (href.startsWith("omem-file:")) return `<a href="${escapeHtml(authUrl(`/api/files/${encodeURIComponent(href.slice(10))}`))}"${t} target="_blank" rel="noopener noreferrer">${inner}</a>`;
      // A code location, [说明](路径:起-止): opens the file (of the run when the text belongs to one, Markdown.vue).
      if ((m = /^((?:[\w.@~-]+\/)*[\w.@~-]+\.[\w]{1,8})(?::L?(\d+)(?:[-–]L?(\d+))?)?$/.exec((() => { try { return decodeURIComponent(href); } catch { return href; } })()))) return `<a class="cite doc code" href="#" data-cite="source" data-uri="${escapeHtml(m[1])}"${m[2] ? ` data-from="${m[2]}" data-to="${m[3] ?? m[2]}"` : ""}${t || ` title="${escapeHtml(m[0])}"`}>${inner || escapeHtml(m[0])}</a>`;
      const safe = /^(https?:|mailto:|#)/i.test(href) ? href : "#";
      return `<a href="${escapeHtml(safe)}"${t} target="_blank" rel="noopener noreferrer">${inner}</a>`;
    },
  },
});

/**
 * [[slug]] / [[space:slug|label]] → wiki: links; bare mem:/msg:/src: refs → links. Raw HTML in originals
 * (Feishu docs) uses `src="omem-file:…"` for local files and `href="src:<id>"` for local sources.
 */
function preprocess(md: string) {
  return legacyReferences(docBlocks(md)
    // A paragraph covered because what it cited was deleted, with its mark (src/context/erasure/pages.ts): set off, the mark not shown.
    .replace(/(这一段的依据已删除，正在重写)<!--erased:[\w-]+:\d+-->/g, '<span class="covered">$1</span>')
    .replace(/\b(src|href)="omem-file:([\w.-]+)"/g, (_, a: string, name: string) => `${a}="${escapeHtml(authUrl(`/api/files/${encodeURIComponent(name)}`))}"`)
    .replace(/<a\b([^>]*?)\bhref="src:([\w-]+)"/g, (_, pre: string, id: string) => `<a${pre}href="#" class="cite doc" data-cite="source" data-ref="${id}"`));
}

const KEPT_ATTRS = ["data-cite", "data-omem", "data-ref", "data-uri", "data-from", "data-to", "data-wiki", "data-mermaid", "data-chart", "target"];

export function renderMarkdown(md: string, opts: { breaks?: boolean; wiki?: PageBase } = {}): string {
  const options = { async: false as const, breaks: !!opts.breaks, wiki: opts.wiki };
  const html = marked.parse(preprocess(md ?? ""), options);
  return DOMPurify.sanitize(html, { ADD_ATTR: KEPT_ATTRS });
}

/**
 * A short text shown in a line or a few (a reason, a summary, a row's subtitle): emphasis, code, links
 * and references as in a page, nothing that makes a block. Lines join into one unless `breaks`.
 */
export function renderInline(md: string, opts: { breaks?: boolean } = {}): string {
  const flat = unblock(md);
  const text = opts.breaks ? flat : flat.replace(/\s*\n\s*/g, " ");
  const html = marked.parseInline(preprocess(text), { async: false, breaks: !!opts.breaks }) as string;
  return DOMPurify.sanitize(html, { ADD_ATTR: KEPT_ATTRS });
}

let mermaidLoader: Promise<typeof import("mermaid").default> | null = null;
/** Loaded once; a failed load (a chunk gone after an update, a dropped connection) is not kept, so the next try loads again. */
function loadMermaid() {
  mermaidLoader ??= import("mermaid")
    .then((m) => {
      const dark = matchMedia("(prefers-color-scheme: dark)").matches && document.documentElement.dataset.theme !== "light";
      // SVG labels keep their line breaks and background after the diagram is sanitized.
      m.default.initialize({ startOnLoad: false, theme: dark || document.documentElement.dataset.theme === "dark" ? "dark" : "neutral",
        securityLevel: "strict", fontFamily: "inherit", htmlLabels: false });
      return m.default;
    })
    .catch((e) => {
      mermaidLoader = null;
      throw e;
    });
  return mermaidLoader;
}

/** A diagram box's source (kept URI-encoded in data-mermaid). */
function mermaidSource(box: HTMLElement) {
  try {
    return decodeURIComponent(box.dataset.mermaid ?? "");
  } catch {
    return box.dataset.mermaid ?? "";
  }
}

/** A diagram that did not draw: says so, shows its source left-aligned, and offers another try. */
function showFailed(box: HTMLElement, reason: string, signal: AbortSignal) {
  box.dataset.done = "1";
  box.classList.add("failed");
  box.replaceChildren();
  const head = document.createElement("div");
  head.className = "mermaid-failed";
  const text = document.createElement("span");
  text.textContent = reason;
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "btn ghost sm";
  retry.textContent = "重试";
  retry.addEventListener("click", () => {
    retry.disabled = true;
    delete box.dataset.done;
    box.classList.remove("failed");
    void drawDiagrams([box], signal);
  });
  head.append(text, retry);
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = mermaidSource(box);
  pre.append(code);
  box.append(head, pre);
}

/** Keep the controls outside the scroller so they stay in reach at either end of a long diagram. */
function sizeDiagram(box: HTMLElement, signal: AbortSignal) {
  const svg = box.querySelector("svg");
  const width = svg?.viewBox.baseVal.width;
  if (!svg || !width || !Number.isFinite(width)) return;
  const panel = document.createElement("div");
  panel.className = "mermaid-view";
  panel.append(svg);
  const tools = document.createElement("div");
  tools.className = "mermaid-tools small muted";
  const hint = document.createElement("span");
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "btn sm ghost";
  tools.append(hint, toggle);
  box.replaceChildren(tools, panel);

  let fit = false, position = 0;
  const refresh = () => {
    // Mermaid's default 16px labels stay at least 14px when the page fits the diagram.
    const wide = panel.clientWidth < width * 14 / 16;
    const scroll = wide && !fit;
    tools.hidden = !wide;
    svg.style.minWidth = scroll ? width + "px" : "";
    if (scroll) {
      panel.tabIndex = 0;
      panel.setAttribute("role", "region");
      panel.setAttribute("aria-label", "图表，可左右滚动");
    } else {
      panel.removeAttribute("tabindex");
      panel.removeAttribute("role");
      panel.removeAttribute("aria-label");
    }
    hint.textContent = fit ? "已显示全图" : "可左右滚动";
    toggle.textContent = fit ? "按原尺寸查看" : "看全图";
  };
  toggle.addEventListener("click", () => {
    if (!fit) position = panel.scrollLeft;
    fit = !fit;
    refresh();
    panel.scrollLeft = fit ? 0 : position;
  });
  const observer = new ResizeObserver(refresh);
  observer.observe(panel);
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  refresh();
}

export function renderMermaid(root: HTMLElement) {
  const boxes = [...root.querySelectorAll<HTMLElement>(".mermaid-box[data-mermaid]")];
  if (!boxes.length) return;
  const controller = new AbortController();
  void drawDiagrams(boxes, controller.signal);
  return () => controller.abort();
}

async function drawDiagrams(boxes: HTMLElement[], signal: AbortSignal) {
  let mermaid: Awaited<ReturnType<typeof loadMermaid>>;
  try {
    mermaid = await loadMermaid();
  } catch {
    if (signal.aborted) return;
    for (const box of boxes) showFailed(box, "画图组件没有加载成功（服务更新过的话，刷新页面后再试）。下面是这张图的源码。", signal);
    return;
  }
  for (const box of boxes) {
    if (signal.aborted) return;
    box.dataset.done = "1";
    const id = `m${Math.random().toString(36).slice(2)}`;
    try {
      const { svg } = await mermaid.render(id, mermaidSource(box));
      if (signal.aborted) return;
      box.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, ADD_TAGS: ["foreignObject"] });
      sizeDiagram(box, signal);
    } catch (e) {
      // mermaid leaves its scratch element behind when a diagram fails.
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
      if (signal.aborted) return;
      const why = String((e as Error)?.message ?? "").split("\n")[0].replace(/[:：]\s*$/, "").slice(0, 160);
      showFailed(box, `这张图没画出来${why ? `：${why}` : ""}。下面是它的源码。`, signal);
    }
  }
}

/** Plain `path/file.ext:12-20` references in rendered text become source citations. */
export function linkifyPaths(root: HTMLElement) {
  const re = /(?<![\w/.-])((?:[\w.@-]+\/)*[\w.@-]+\.[a-zA-Z]{1,6}):(\d+)(?:[-–](\d+))?/g;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest("a, pre, .mermaid-box") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const text = node.data;
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      frag.append(text.slice(last, m.index));
      const a = document.createElement("a");
      a.className = "cite";
      a.href = "#";
      a.dataset.cite = "source";
      a.dataset.uri = m[1];
      a.dataset.from = m[2];
      a.dataset.to = m[3] ?? m[2];
      a.textContent = m[0];
      frag.append(a);
      last = m.index + m[0].length;
    }
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

/**
 * ```chart blocks (a ChartSpec as JSON, see packages/plugin-sdk/charts.ts): drawn with the app's charts
 * after the text renders. A block that is not a chart stays as its source.
 */
export async function renderCharts(root: HTMLElement) {
  const boxes = [...root.querySelectorAll<HTMLElement>(".chart-box[data-chart]")].filter((b) => !b.dataset.done);
  if (!boxes.length) return;
  const { mountChart } = await import("@omem-ai/plugin-sdk/charts");
  for (const box of boxes) {
    box.dataset.done = "1";
    try {
      const spec = JSON.parse(decodeURIComponent(box.dataset.chart ?? ""));
      if (!spec || !Array.isArray(spec.labels) || !Array.isArray(spec.series)) throw new Error("不是图表数据");
      box.innerHTML = "";
      const el = document.createElement("div");
      el.className = "chart-mount";
      box.appendChild(el);
      mountChart(el, { kind: "line", ...spec });
    } catch {
      box.classList.add("chart-failed");
    }
  }
}
