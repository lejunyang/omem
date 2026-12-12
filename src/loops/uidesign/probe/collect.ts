/**
 * Reading a page as a tree with its computed styles (docs/v2/loops/ui-design.md §8.3): the in-page side of a
 * page probe, one piece of code for both sources. The browser extension bundles it into an injected
 * script (chrome/src/inject/ui-probe.ts); the host's headless browser runs it as an expression
 * (`probeExpression`, loops/uidesign/probe/server.ts).
 *
 * Because the host sends it as source text, `collectProbe` and each of the `PROBE_PARTS` are
 * self-contained: they use nothing of this module but their own parameters and the page's globals
 * (`document`, `window`), and the parts reach `collectProbe` as an argument. Keep it that way; the
 * test evaluates `probeExpression` in a fake page to hold it. Plain DOM code, no extension API, and
 * the answer is plain JSON.
 */
import type { ComponentEntry, ProbeNode, Spec } from "../types.ts";

/** How a component or custom block is recognized on a page: any of its classes or data attributes. */
export type CompMatcher = {
  name: string;
  custom?: boolean;
  classes: string[];
  attrs: { name: string; value: string }[];
  /** Variant property → its value → the class that says so. */
  variants?: Record<string, Record<string, string>>;
};

export type CollectOptions = {
  /** The root element, a CSS selector; default `body`. */
  selector?: string;
  /** Elements read at most (default 5000): past it the rest is left out and the probe says so. */
  maxNodes?: number;
  /** Element depth at most (default 60). */
  maxDepth?: number;
  /** Data attributes that carry a source location (default `data-insp-path`, `data-source`, `data-loc`). */
  srcAttrs?: string[];
  components?: CompMatcher[];
  /** Characters of an element's own text kept (default 200). */
  textMax?: number;
};

export type CollectResult =
  | { ok: true; url: string; title: string; viewport: [number, number]; dpr: number; root: ProbeNode; nodes: number; truncated: boolean; notes: string[] }
  | { ok: false; url: string; error: string };

export const DEFAULT_SRC_ATTRS = ["data-insp-path", "data-source", "data-loc"];
export const DEFAULT_MAX_NODES = 5000;
export const DEFAULT_MAX_DEPTH = 60;
/** Data attributes that name a custom block on the page, whatever the spec says (`data-comp="StatCard"`). */
const BLOCK_ATTRS = ["data-comp", "data-component", "data-block"];

// ---- the parts: pure, each self-contained ---------------------------------------------------------

/** Class names that are stable enough to find an element again: not generated hashes (CSS modules, CSS-in-JS). At most three. */
export function stableClasses(classes: string[]): string[] {
  const out: string[] = [];
  for (const c of classes) {
    if (out.length >= 3) break;
    if (!/^-?[A-Za-z_][\w-]*$/.test(c) || c.length > 40) continue;
    if (/^(css|sc|jsx|emotion|svelte|astro|styled|tw)-/i.test(c)) continue;
    // A tail of letters and digits after a separator, with digits in it: `title_a3f9k`, `Card-module__x1y2z`.
    const tail = /[-_]([A-Za-z0-9]{5,})$/.exec(c);
    if (tail && /\d/.test(tail[1]) && /[A-Za-z]/.test(tail[1])) continue;
    if (/^_?[A-Za-z0-9]{6,}$/.test(c) && /\d/.test(c) && /[A-Za-z]/.test(c) && !/^[a-z]+\d{1,2}$/.test(c)) continue;
    out.push(c);
  }
  return out;
}

/**
 * One step of a selector. `sameMatch`: siblings of the same tag (itself included) that carry all of
 * `classes`; more than one needs `:nth-of-type`. An id unique in its document (or shadow root), or a
 * `data-testid`, makes the step an anchor: the selector starts there.
 */
export function segmentFor(e: { tag: string; id?: string | null; idUnique?: boolean; testId?: string | null; classes: string[]; nth: number; sameMatch: number }): { seg: string; anchor: boolean } {
  if (e.id && e.idUnique && /^[A-Za-z][\w-]*$/.test(e.id)) return { seg: `#${e.id}`, anchor: true };
  if (e.testId && e.testId.length <= 80) return { seg: `[data-testid="${e.testId.replace(/["\\]/g, "\\$&")}"]`, anchor: true };
  if (e.tag === "body" || e.tag === "html") return { seg: e.tag, anchor: true };
  const tag = /^[a-z][a-z0-9-]*$/.test(e.tag) ? e.tag : "*";
  return { seg: `${tag}${e.classes.map((c) => `.${c}`).join("")}${e.sameMatch > 1 ? `:nth-of-type(${e.nth})` : ""}`, anchor: false };
}

/** A source-location attribute's value as `file:line` (a column after it is dropped); anything else as it is, or nothing. */
export function normalizeSrc(value: string | null | undefined): string | undefined {
  const v = (value ?? "").trim().split(/[?#]/)[0];
  if (!v || v.length > 300) return undefined;
  const m = /^(.+?):(\d+)(?::\d+)*$/.exec(v);
  return m ? `${m[1]}:${m[2]}` : v;
}

/**
 * Text cut off by its own box: it overflows (scroll size past the client size) where overflow hides
 * it, and nothing says so (`text-overflow: ellipsis` across, `-webkit-line-clamp` down). An inline box
 * has no overflow of its own.
 */
export function isClipped(m: { hasText: boolean; display: string; sw: number; cw: number; sh: number; ch: number; ox: string; oy: string; textOverflow: string; lineClamp?: string | null }): boolean {
  if (!m.hasText || m.display === "inline" || m.cw <= 0 || m.ch <= 0) return false;
  const hides = (o: string) => o === "hidden" || o === "clip";
  const across = m.sw > m.cw + 1 && hides(m.ox) && m.textOverflow !== "ellipsis";
  const clamp = !!m.lineClamp && m.lineClamp !== "none" && m.lineClamp !== "0";
  const down = m.sh > m.ch + 1 && hides(m.oy) && !clamp;
  return across || down;
}

/** The component or custom block an element is, by its classes and attributes, with the variants its classes say. */
export function matchComp(classes: string[], attrs: Record<string, string>, matchers: CompMatcher[]): ProbeNode["comp"] | undefined {
  for (const m of matchers) {
    const hit = m.classes.some((c) => classes.includes(c)) || m.attrs.some((a) => attrs[a.name] === a.value);
    if (!hit) continue;
    let variants: Record<string, string> | undefined;
    for (const [prop, values] of Object.entries(m.variants ?? {})) {
      for (const [value, cls] of Object.entries(values)) if (classes.includes(cls)) (variants ??= {})[prop] = value;
    }
    return { name: m.name, ...(variants ? { variants } : {}), ...(m.custom ? { custom: true } : {}) };
  }
  return undefined;
}

/** The style a node keeps, from its computed style (`cs` with camel-case keys, values as the browser gives them). */
export function styleOf(cs: Record<string, string>, parentColor: string | undefined, hasText: boolean): ProbeNode["style"] {
  const px = (v: string | undefined) => {
    const n = Number.parseFloat(v ?? "");
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined;
  };
  const clear = (c: string | undefined) => !c || c === "transparent" || /^rgba\([^)]*,\s*0\s*\)$/.test(c) || /\/\s*0\s*\)$/.test(c);
  const s: ProbeNode["style"] = {};
  if (cs.color && (hasText || cs.color !== parentColor)) s.color = cs.color;
  if (!clear(cs.backgroundColor)) s.bg = cs.backgroundColor;
  if (hasText) {
    const size = px(cs.fontSize);
    if (size) s.fontSize = size;
    const weight = Number(cs.fontWeight);
    if (Number.isFinite(weight) && weight > 0) s.fontWeight = weight;
    const lh = cs.lineHeight && cs.lineHeight !== "normal" ? px(cs.lineHeight) : undefined;
    if (lh) s.lineHeight = lh;
  }
  const radius = px(cs.borderTopLeftRadius);
  if (radius) s.radius = radius;
  for (const side of ["Top", "Right", "Bottom", "Left"]) {
    const width = px(cs[`border${side}Width`]);
    const style = cs[`border${side}Style`];
    if (width && style && style !== "none" && style !== "hidden" && !clear(cs[`border${side}Color`])) {
      s.border = `${width}px ${style} ${cs[`border${side}Color`]}`;
      break;
    }
  }
  if (cs.boxShadow && cs.boxShadow !== "none") s.shadow = cs.boxShadow;
  const opacity = px(cs.opacity);
  if (opacity !== undefined && opacity < 1) s.opacity = opacity;
  const flex = cs.display === "flex" || cs.display === "inline-flex";
  const grid = cs.display === "grid" || cs.display === "inline-grid";
  if (flex || grid) {
    if (flex) s.dir = (cs.flexDirection ?? "").startsWith("column") ? "column" : "row";
    const gap = px(flex && s.dir === "column" ? cs.rowGap : cs.columnGap) ?? px(cs.rowGap);
    if (gap) s.gap = gap;
    if (cs.alignItems && cs.alignItems !== "normal") s.align = cs.alignItems;
    if (cs.justifyContent && cs.justifyContent !== "normal") s.justify = cs.justifyContent;
  }
  const pad = [px(cs.paddingTop) ?? 0, px(cs.paddingRight) ?? 0, px(cs.paddingBottom) ?? 0, px(cs.paddingLeft) ?? 0] as [number, number, number, number];
  if (pad.some((p) => p > 0)) s.pad = pad;
  return s;
}

/**
 * A wrapper the tree folds away: no text, style, component or source location of its own, and only
 * one child (the caller checks the count); its child takes its place.
 */
export function isWrapper(n: { tag: string; text?: string; comp?: unknown; src?: string; clipped?: boolean; style: ProbeNode["style"] }): boolean {
  if (n.text || n.comp || n.src || n.clipped) return false;
  if (!["div", "span", "section", "article", "main", "header", "footer", "nav", "aside", "p", "slot"].includes(n.tag) && n.tag.indexOf("-") < 0) return false;
  const s = n.style;
  return !(s.bg || s.radius || s.border || s.shadow || s.opacity !== undefined || s.pad || s.dir || s.gap);
}

export const PROBE_PARTS = { stableClasses, segmentFor, normalizeSrc, isClipped, matchComp, styleOf, isWrapper };
export type ProbeParts = typeof PROBE_PARTS;

// ---- the page walk ---------------------------------------------------------------------------------

/** Read the page (in the page). Self-contained: see the note at the top. */
export function collectProbe(opts: CollectOptions, parts: ProbeParts = PROBE_PARTS): CollectResult {
  const P = parts;
  const doc = document;
  const win = window;
  const url = String(win.location?.href ?? "");
  const maxNodes = Math.max(1, Math.min(opts.maxNodes ?? 5000, 20000));
  const maxDepth = Math.max(1, Math.min(opts.maxDepth ?? 60, 200));
  const srcAttrs = opts.srcAttrs?.length ? opts.srcAttrs : ["data-insp-path", "data-source", "data-loc"];
  const matchers = opts.components ?? [];
  const attrNames = [...new Set(matchers.flatMap((m) => m.attrs.map((a) => a.name)))];
  const textMax = opts.textMax ?? 200;
  const SKIP = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "title", "br", "wbr", "base", "param", "source", "track", "datalist"]);
  const LEAF = new Set(["svg", "img", "canvas", "video", "audio", "input", "select", "textarea", "math", "picture", "object", "embed"]);
  const CONTROLS = new Set(["button", "input", "select", "textarea"]);
  const notes = new Set<string>();
  let read = 0;
  let truncated = false;
  let deep = false;

  let rootEl: Element | null;
  try {
    rootEl = opts.selector ? doc.querySelector(opts.selector) : doc.body;
  } catch (e) {
    return { ok: false, url, error: `选择器写得不对：${opts.selector}（${(e as Error).message}）` };
  }
  if (!rootEl) return { ok: false, url, error: opts.selector ? `页面上没有 ${opts.selector}` : "页面还没有 body" };

  // ---- selectors ----
  const segs = new Map<Element, { seg: string; anchor: boolean }>();
  const segOf = (el: Element) => {
    let s = segs.get(el);
    if (s) return s;
    const tag = el.tagName.toLowerCase();
    const id = el.getAttribute("id");
    let idUnique = false;
    if (id && /^[A-Za-z][\w-]*$/.test(id)) {
      const scope = el.getRootNode() as Document | ShadowRoot;
      try {
        idUnique = typeof scope.querySelectorAll === "function" && scope.querySelectorAll(`#${id}`).length === 1;
      } catch {
        idUnique = false;
      }
    }
    const classes = P.stableClasses(Array.from(el.classList ?? []));
    const holder = (el.parentElement ?? el.parentNode) as ParentNode | null;
    const siblings = holder ? Array.from(holder.children ?? []).filter((x) => x.tagName === el.tagName) : [el];
    const nth = siblings.indexOf(el) + 1;
    const sameMatch = siblings.filter((x) => classes.every((c) => x.classList.contains(c))).length;
    s = P.segmentFor({ tag, id, idUnique, testId: el.getAttribute("data-testid"), classes, nth: nth || 1, sameMatch });
    segs.set(el, s);
    return s;
  };
  const selectorOf = (el: Element): string => {
    const scopes: string[] = [];
    let cur: Element | null = el;
    for (let hops = 0; cur && hops < 20; hops++) {
      const chain: string[] = [];
      let node: Element = cur;
      for (;;) {
        const s = segOf(node);
        chain.unshift(s.seg);
        if (s.anchor || !node.parentElement) break;
        node = node.parentElement;
      }
      scopes.unshift(chain.join(" > "));
      const root = node.getRootNode() as Node & { host?: Element };
      if (root && root.host) {
        cur = root.host;
        continue;
      }
      let frame: Element | null = null;
      try {
        frame = (node.ownerDocument?.defaultView?.frameElement as Element | null) ?? null;
      } catch {
        frame = null;
      }
      if (frame && node.ownerDocument !== doc) {
        cur = frame;
        continue;
      }
      break;
    }
    return scopes.join(" >>> ");
  };

  // ---- the walk ----
  type Raw = { el: Element; node: ProbeNode; abs: [number, number, number, number]; content: [number, number]; children: Raw[] };
  const num = (v: string) => {
    const n = Number.parseFloat(v);
    return Number.isFinite(n) ? n : 0;
  };
  const ownText = (el: Element) => {
    let t = "";
    for (const n of Array.from(el.childNodes ?? [])) if (n.nodeType === 3) t += (n as Text).data;
    t = t.replace(/\s+/g, " ").trim();
    return t.length > textMax ? `${t.slice(0, textMax)}…` : t;
  };
  const kidsOf = (el: Element, tag: string, frame: [number, number], content: [number, number]): { els: Element[]; frame: [number, number] } | { placeholder: string } => {
    if (LEAF.has(tag)) return { els: [], frame };
    if (tag === "iframe" || tag === "frame") {
      let inner: Document | null = null;
      try {
        inner = (el as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      if (!inner?.body) return { placeholder: "跨域或没有加载的 iframe，里面没有读" };
      return { els: [inner.body], frame: content };
    }
    if (tag === "slot") {
      const assigned = (el as HTMLSlotElement).assignedElements?.({ flatten: true }) ?? [];
      return { els: assigned.length ? assigned : Array.from(el.children), frame };
    }
    const shadow = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
    return { els: Array.from((shadow ?? el).children ?? []), frame };
  };

  const walk = (el: Element, depth: number, frame: [number, number], parentColor: string | undefined, libComp: string | undefined, isRoot: boolean): { raws: Raw[]; more: number } => {
    const tag = el.tagName.toLowerCase();
    if (SKIP.has(tag) || tag.startsWith("omem-")) return { raws: [], more: 0 };
    const view = el.ownerDocument?.defaultView ?? win;
    const cs = view.getComputedStyle(el) as unknown as Record<string, string> & CSSStyleDeclaration;
    if (cs.display === "none") return { raws: [], more: 0 };
    const rect = el.getBoundingClientRect();
    const hidden = cs.visibility === "hidden" || cs.visibility === "collapse";
    const empty = rect.width <= 0 || rect.height <= 0;
    if (!isRoot && (num(cs.opacity) === 0 && cs.opacity !== "" || (el.getAttribute("aria-hidden") === "true" && (hidden || empty)))) return { raws: [], more: 0 };
    const abs: [number, number, number, number] = [rect.left + frame[0], rect.top + frame[1], rect.width, rect.height];
    const content: [number, number] = [abs[0] + num(cs.borderLeftWidth) + num(cs.paddingLeft), abs[1] + num(cs.borderTopWidth) + num(cs.paddingTop)];
    // An element with no box of its own still lays out its children (display: contents, a zero-height
    // box they overflow, visibility: hidden with visible children): they join its parent.
    const passThrough = !isRoot && (cs.display === "contents" || hidden || (empty && cs.overflow === "visible"));
    if (!isRoot && empty && !passThrough) return { raws: [], more: 0 };
    const kids = kidsOf(el, tag, frame, content);
    const classes = Array.from(el.classList ?? []);
    const attrs: Record<string, string> = {};
    for (const name of attrNames) {
      const v = el.getAttribute(name);
      if (v !== null) attrs[name] = v;
    }
    const color = cs.color;
    if (passThrough) {
      const out: Raw[] = [];
      let more = 0;
      if ("els" in kids) for (const k of kids.els) {
        const r = walk(k, depth, kids.frame, parentColor, libComp, false);
        out.push(...r.raws);
        more += r.more;
      }
      return { raws: out, more };
    }
    if (read >= maxNodes) {
      truncated = true;
      return { raws: [], more: 1 };
    }
    read++;
    const text = ownText(el);
    let comp = P.matchComp(classes, attrs, matchers);
    // A native control inside a library component is the component's own part, not a hand-written control.
    if (!comp && libComp && CONTROLS.has(tag)) comp = { name: libComp };
    const style = P.styleOf(cs, parentColor, !!text);
    let src: string | undefined;
    for (const a of srcAttrs) {
      src = P.normalizeSrc(el.getAttribute(a));
      if (src) break;
    }
    const clipped = !!text && P.isClipped({ hasText: true, display: cs.display, sw: el.scrollWidth, cw: el.clientWidth, sh: el.scrollHeight, ch: el.clientHeight,
      ox: cs.overflowX, oy: cs.overflowY, textOverflow: cs.textOverflow, lineClamp: (cs as Record<string, string>).webkitLineClamp ?? null });
    const node: ProbeNode = { id: "", sel: "", tag, ...(text ? { text } : {}), ...(comp ? { comp } : {}), box: [0, 0, 0, 0], style, ...(src ? { src } : {}), ...(clipped ? { clipped: true } : {}), children: [] };
    const raw: Raw = { el, node, abs, content, children: [] };
    let more = 0;
    if ("placeholder" in kids) {
      node.name = kids.placeholder;
      notes.add("跨域的 iframe 只记了占位节点，里面没有读");
    } else if (depth >= maxDepth) {
      more = kids.els.length;
      if (more) deep = true;
    } else {
      const lib = comp && !comp.custom ? comp.name : libComp;
      for (const k of kids.els) {
        const r = walk(k, depth + 1, kids.frame, color, lib, false);
        raw.children.push(...r.raws);
        more += r.more;
      }
    }
    if (more) node.more = more;
    if (!isRoot && !more && raw.children.length === 1 && P.isWrapper(node)) return { raws: raw.children, more: 0 };
    return { raws: [raw], more: 0 };
  };

  let rootColor: string | undefined;
  try {
    rootColor = rootEl.parentElement ? (rootEl.ownerDocument?.defaultView ?? win).getComputedStyle(rootEl.parentElement).color : undefined;
  } catch {
    rootColor = undefined;
  }
  const top = walk(rootEl, 0, [0, 0], rootColor, undefined, true);
  if (!top.raws.length) return { ok: false, url, error: `${opts.selector ?? "body"} 在页面上看不见（没有显示或尺寸为 0）` };

  let seq = 0;
  const finish = (r: Raw, origin: [number, number]): ProbeNode => {
    const n = r.node;
    n.id = `n${++seq}`;
    n.sel = selectorOf(r.el);
    n.box = [Math.round(r.abs[0] - origin[0]), Math.round(r.abs[1] - origin[1]), Math.round(r.abs[2]), Math.round(r.abs[3])];
    n.children = r.children.map((c) => finish(c, r.content));
    return n;
  };
  // The root's box is in page coordinates (scrolling does not move it).
  const root = finish(top.raws[0], [-(win.scrollX ?? 0), -(win.scrollY ?? 0)]);
  if (truncated) notes.add(`只读了前 ${maxNodes} 个元素，后面的没有读（节点上的 more 是略去的子元素数）`);
  if (deep) notes.add(`超过 ${maxDepth} 层的元素没有读（节点上的 more 是略去的子元素数）`);
  return { ok: true, url, title: String(doc.title ?? ""), viewport: [win.innerWidth, win.innerHeight], dpr: win.devicePixelRatio || 1, root, nodes: seq, truncated, notes: [...notes] };
}

/** The expression the host's headless browser evaluates: `collectProbe` with its parts, as source text. */
export function probeExpression(opts: CollectOptions): string {
  const parts = Object.entries(PROBE_PARTS).map(([name, fn]) => `${name}: ${fn.toString()}`).join(",\n");
  return `(${collectProbe.toString()})(${JSON.stringify(opts)}, {\n${parts}\n})`;
}

// ---- from a spec ---------------------------------------------------------------------------------

/** A custom block's class names from its code path: `src/blocks/StatCard` → `stat-card`, `StatCard`, `statCard`. */
function pathClasses(path: string): string[] {
  const base = path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop()?.replace(/\.[A-Za-z]+$/, "").replace(/^index$/, "") ?? "";
  if (!base || !/^[A-Za-z][\w-]*$/.test(base)) return [];
  const kebab = base.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();
  const camel = kebab.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  return [...new Set([kebab, base, camel])];
}

/**
 * What the page script needs of a spec's components: a library component by its class prefix (the
 * prefix itself as a class; a variant by its class), a custom block by the class names of its code
 * path or a `data-comp` / `data-component` / `data-block` attribute naming it.
 */
export function compMatchers(spec: Pick<Spec, "components"> | null | undefined): CompMatcher[] {
  const out: CompMatcher[] = [];
  for (const c of spec?.components ?? []) {
    const variants: Record<string, Record<string, string>> = {};
    for (const [prop, values] of Object.entries(c.variants ?? {})) {
      for (const [value, v] of Object.entries(values)) if (v.class) (variants[prop] ??= {})[value] = v.class;
    }
    const custom = (c as ComponentEntry).kind === "custom";
    const classes = custom ? pathClasses(c.code?.path ?? "") : c.code?.classPrefix ? [c.code.classPrefix] : [];
    const names = custom ? [...new Set([c.name, c.code?.component, c.code?.path ? pathClasses(c.code.path)[1] : undefined].filter((x): x is string => !!x))] : [];
    const attrs = names.flatMap((value) => BLOCK_ATTRS.map((name) => ({ name, value })));
    if (!classes.length && !attrs.length) continue;
    out.push({ name: c.name, ...(custom ? { custom: true } : {}), classes, attrs, ...(Object.keys(variants).length ? { variants } : {}) });
  }
  return out;
}
