/**
 * Reading style values out of source files for the source check (docs/v2/loops/ui-design.md §8.2), without a
 * parser dependency: a forgiving scanner for CSS, Less and SCSS (and `<style>` in Vue files), the
 * literal entries of inline styles and obvious style objects in JSX / TSX and Vue templates, and the
 * plain tags a template writes. What it cannot make sense of is skipped, never an error.
 */

import { kebab } from "./values.ts";

/** One `property: value` with the selector it sits under (a synthesized `<tag.class>` for an inline style). */
export type Decl = {
  selector: string;
  prop: string;
  value: string;
  line: number;
  /** From an inline style or a style object (not a style sheet). */
  inline?: boolean;
  interpolated?: boolean;
  /** The value was a bare JS number: px for lengths where React adds px (`numbersArePx`). */
  bare?: boolean;
  numbersArePx?: boolean;
};

/** A plain element a template writes (`<button>`, `<div @click>`). */
export type TagUse = { tag: string; line: number; clickable: boolean; type?: string };

export type Scan = { decls: Decl[]; tags: TagUse[] };

export type FileKind = "css" | "less" | "scss" | "vue" | "jsx" | "html";

/** What a path is read as; null for a file the check does not read. */
export function fileKind(path: string): FileKind | null {
  const ext = /\.([a-z]+)$/i.exec(path)?.[1]?.toLowerCase();
  if (!ext) return null;
  if (ext === "css" || ext === "pcss" || ext === "postcss") return "css";
  if (ext === "less") return "less";
  if (ext === "scss") return "scss";
  if (ext === "vue") return "vue";
  if (["jsx", "tsx", "js", "ts", "mjs", "cjs", "mts", "cts"].includes(ext)) return "jsx";
  if (ext === "html" || ext === "htm") return "html";
  return null;
}

/** Offset → 1-based line, by binary search over the line starts. */
function lineIndex(text: string) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return (offset: number) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

export function scanFile(path: string, text: string): Scan | null {
  const kind = fileKind(path);
  if (!kind) return null;
  const lineOf = lineIndex(text);
  const out: Scan = { decls: [], tags: [] };
  if (kind === "css" || kind === "less" || kind === "scss") scanSheet(text, 0, text.length, kind, lineOf, out.decls, []);
  else if (kind === "vue") {
    for (const b of blocks(text, "style")) scanSheet(text, b.from, b.to, sheetLang(b.attrs), lineOf, out.decls, []);
    const t = templateRange(text);
    if (t) scanTags(text, t.from, t.to, "vue", lineOf, out);
    for (const b of blocks(text, "script")) scanScript(text, b.from, b.to, lineOf, out, /\blang\s*=\s*["'][jt]sx["']/.test(b.attrs));
  } else if (kind === "html") {
    for (const b of blocks(text, "style")) scanSheet(text, b.from, b.to, "css", lineOf, out.decls, []);
    scanTags(text, 0, text.length, "html", lineOf, out);
  } else scanScript(text, 0, text.length, lineOf, out, true);
  return out;
}

function sheetLang(attrs: string): "css" | "less" | "scss" {
  const lang = /\blang\s*=\s*["']?(\w+)/.exec(attrs)?.[1]?.toLowerCase();
  return lang === "less" ? "less" : lang === "scss" || lang === "sass" ? "scss" : "css";
}

/** The top-level `<style>` / `<script>` blocks of a Vue or HTML file: their attributes and inner range. */
function blocks(text: string, tag: string): { attrs: string; from: number; to: number }[] {
  const out: { attrs: string; from: number; to: number }[] = [];
  const open = new RegExp(`<${tag}(\\s[^>]*)?>`, "gi");
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const from = m.index + m[0].length;
    const end = text.toLowerCase().indexOf(`</${tag}>`, from);
    const to = end < 0 ? text.length : end;
    // An indented-syntax Sass block has no braces to read.
    if (!(tag === "style" && /\blang\s*=\s*["']?sass\b/i.test(m[1] ?? ""))) out.push({ attrs: m[1] ?? "", from, to });
    open.lastIndex = to;
  }
  return out;
}

function templateRange(text: string): { from: number; to: number } | null {
  const m = /<template(\s[^>]*)?>/i.exec(text);
  if (!m) return null;
  const end = text.toLowerCase().lastIndexOf("</template>");
  return { from: m.index + m[0].length, to: end > m.index ? end : text.length };
}

// ---- style sheets -----------------------------------------------------------------------------------

/**
 * CSS / Less / SCSS between `from` and `to`. Nesting is followed (`&` joins with the parent), at-rules
 * keep the selector they sit in, comments and strings are skipped, interpolation (`#{…}`, `@{…}`) is
 * carried along as text. Declarations of variables (`$x:`, `@x:`, `--x:`) and mixin calls are not
 * declarations of a property and are left out.
 */
export function scanSheet(text: string, from: number, to: number, lang: "css" | "less" | "scss", lineOf: (o: number) => number, out: Decl[], outer: string[], extra?: Partial<Decl>, template?: string) {
  const stack: (string | null)[] = [...outer];
  let buf = "";
  let start = -1;
  let paren = 0;
  const flushDecl = (end: number) => {
    const s = buf.trim();
    if (s && start >= 0) {
      const d = declOf(s);
      if (d) {
        // Keep the masked declaration for other rules, but do not infer font parts across a hole.
        const interpolated = d.prop === "font" && template?.slice(start, end).includes("${");
        out.push({ selector: selectorOf(stack), prop: d.prop, value: d.value, line: lineOf(start), ...extra, ...(interpolated ? { interpolated: true } : {}) });
      }
    }
    buf = "";
    start = -1;
  };
  for (let i = from; i < to; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (c === "/" && n === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 || end >= to ? to : end + 1;
      continue;
    }
    if (c === "/" && n === "/" && paren === 0 && lang !== "css") {
      const end = text.indexOf("\n", i);
      i = end < 0 || end >= to ? to : end - 1;
      continue;
    }
    if (start < 0 && !/\s/.test(c)) start = i;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < to && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      buf += text.slice(i, Math.min(j + 1, to));
      i = j;
      continue;
    }
    if ((c === "#" || c === "@" || c === "$") && n === "{") {
      let depth = 0;
      let j = i + 1;
      for (; j < to; j++) {
        if (text[j] === "{") depth++;
        else if (text[j] === "}" && --depth === 0) break;
      }
      buf += text.slice(i, Math.min(j + 1, to));
      i = j;
      continue;
    }
    if (c === "(") paren++;
    else if (c === ")") paren = Math.max(0, paren - 1);
    if (paren > 0) {
      buf += c;
      continue;
    }
    if (c === "{") {
      const sel = buf.trim();
      // An at-rule (@media, @include x {…}) or a nested property (`font: {`) keeps the selector around it.
      stack.push((sel.startsWith("@") && !sel.startsWith("@{")) || sel.endsWith(":") ? null : sel);
      buf = "";
      start = -1;
    } else if (c === ";") flushDecl(i);
    else if (c === "}") {
      flushDecl(i);
      if (stack.length > outer.length) stack.pop();
    } else buf += c;
  }
  flushDecl(to);
}

function declOf(s: string): { prop: string; value: string } | null {
  if (/^[@$]/.test(s) || s.startsWith("--")) return null;
  let paren = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "(") paren++;
    else if (c === ")") paren--;
    else if (c === ":" && paren === 0) {
      const prop = s.slice(0, i).trim();
      if (!/^-?[a-zA-Z][a-zA-Z0-9-]*$/.test(prop)) return null;
      const value = s.slice(i + 1).trim().replace(/\s*!important\s*$/i, "").trim();
      return value ? { prop: prop.toLowerCase(), value } : null;
    }
  }
  return null;
}

function selectorOf(stack: (string | null)[]): string {
  let sel = "";
  for (const s of stack) {
    if (s === null) continue;
    sel = s.includes("&") ? s.replace(/&/g, sel) : sel ? `${sel} ${s}` : s;
  }
  return sel.replace(/\s+/g, " ").trim();
}

// ---- scripts ----------------------------------------------------------------------------------------

/**
 * A script: its JSX tags (with inline styles), objects assigned to a name that says style or css
 * (`const cardStyle = {…}`, `StyleSheet.create({…})`), and CSS in tagged templates (`css\`…\``, `styled.div\`…\``).
 */
function scanScript(text: string, from: number, to: number, lineOf: (o: number) => number, out: Scan, jsx: boolean) {
  const part = text.slice(from, to);
  const named = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]{1,200})?=\s*(?:StyleSheet\.create\(\s*)?\{/g;
  for (let m = named.exec(part); m; m = named.exec(part)) {
    if (!/style|css/i.test(m[1])) continue;
    const open = from + m.index + m[0].length - 1;
    const end = parseObject(text, open, to, "", lineOf, out.decls, jsx);
    named.lastIndex = Math.max(named.lastIndex, end - from);
  }
  const tagged = /\b(?:css|injectGlobal|createGlobalStyle|keyframes|styled\.[A-Za-z]+|styled\([^()]{0,200}\)(?:\.attrs\([^()]*\))?)\s*`/g;
  for (let m = tagged.exec(part); m; m = tagged.exec(part)) {
    const open = from + m.index + m[0].length;
    const close = templateEnd(text, open, to);
    // The ${…} holes are blanked (same length) so that lines and offsets stay.
    const template = text.slice(open, close);
    const masked = blankHoles(template);
    scanSheet(masked, 0, masked.length, "scss", (o) => lineOf(o + open), out.decls, [], { inline: true }, template);
    tagged.lastIndex = close - from;
  }
  if (jsx) scanTags(text, from, to, "jsx", lineOf, out);
}

function templateEnd(text: string, from: number, to: number): number {
  for (let i = from; i < to; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i;
    else if (text[i] === "$" && text[i + 1] === "{") i = skipExpr(text, i + 2, to, "}");
  }
  return to;
}

function blankHoles(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "$" && s[i + 1] === "{") {
      const end = Math.min(skipExpr(s, i + 2, s.length, "}") + 1, s.length);
      out += s.slice(i, end).replace(/[^\n]/g, " ");
      i = end - 1;
    } else out += s[i];
  }
  return out;
}

/**
 * Skip a JS expression from `i` to the first top-level character in `stops` (or a closing bracket
 * that is not its own), through strings, template literals, comments and nested brackets. Returns the
 * offset of that character (or `to`).
 */
function skipExpr(text: string, i: number, to: number, stops: string): number {
  let depth = 0;
  for (; i < to; i++) {
    const c = text[i];
    if (depth === 0 && stops.includes(c)) return i;
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < to && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1;
      i = j;
    } else if (c === "`") i = templateEnd(text, i + 1, to);
    else if (c === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      i = end < 0 ? to : end;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? to : end + 1;
    } else if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return to;
}

/**
 * An object literal starting at `open` (`{`): each `key: literal` becomes a declaration, a nested
 * object is read under its key as the selector (`'&:hover': {…}`, `card: {…}`). Values that are not
 * literals (identifiers, member access, calls) are skipped. Returns the offset after the closing `}`.
 */
function parseObject(text: string, open: number, to: number, selector: string, lineOf: (o: number) => number, out: Decl[], numbersArePx: boolean): number {
  let i = open + 1;
  for (let guard = 0; i < to && guard < 10_000; guard++) {
    while (i < to && /[\s,]/.test(text[i])) i++;
    if (text[i] === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const end = text[i + 1] === "/" ? text.indexOf("\n", i) : text.indexOf("*/", i) + 1;
      i = end <= 0 ? to : end + 1;
      continue;
    }
    if (i >= to) return to;
    if (text[i] === "}") return i + 1;
    const keyAt = i;
    let key: string | null = null;
    const ident = /^[A-Za-z_$][\w$-]*/.exec(text.slice(i, i + 200));
    if (text[i] === '"' || text[i] === "'") {
      const end = text.indexOf(text[i], i + 1);
      if (end < 0 || end >= to) return to;
      key = text.slice(i + 1, end);
      i = end + 1;
    } else if (ident) {
      key = ident[0];
      i += key.length;
    }
    while (i < to && /\s/.test(text[i])) i++;
    if (key === null || text[i] !== ":") {
      // A spread, a computed key, a shorthand or a method: skip to the next entry.
      const end = skipExpr(text, i, to, ",}");
      if (end >= to) return to;
      i = text[end] === "," ? end + 1 : end;
      continue;
    }
    i++;
    while (i < to && /\s/.test(text[i])) i++;
    if (text[i] === "{") {
      const sub = selector ? (key.includes("&") ? key.replace(/&/g, selector) : `${selector} ${key}`) : key;
      i = parseObject(text, i, to, sub, lineOf, out, numbersArePx);
      continue;
    }
    const end = skipExpr(text, i, to, ",}");
    const raw = text.slice(i, end).trim();
    const lit = literal(raw);
    if (lit !== null && !/^[A-Z]/.test(key)) out.push({ selector, prop: kebab(key), value: lit.value, line: lineOf(keyAt), inline: true, bare: lit.bare, numbersArePx });
    if (end >= to) return to;
    i = text[end] === "," ? end + 1 : end;
  }
  return i;
}

function literal(raw: string): { value: string; bare: boolean } | null {
  if (/^-?\d*\.?\d+$/.test(raw)) return { value: raw, bare: true };
  // A CSS family can use the opposite quotes inside a JS string literal.
  const q = /^(?:'([^'\\\n]*)'|"([^"\\\n]*)")$/.exec(raw);
  if (q) return { value: q[1] ?? q[2], bare: false };
  const t = /^`([^`$\\]*)`$/.exec(raw);
  if (t) return { value: t[1], bare: false };
  return null;
}

// ---- templates --------------------------------------------------------------------------------------

const PLAIN = new Set(["button", "input", "select", "textarea", "div", "span", "a", "li", "img"]);

/**
 * Tags in a Vue template, HTML or JSX: the plain ones a rule may ask about, and their inline styles
 * (`style="…"`, `:style="{…}"`, `style={{…}}`, `sx={{…}}`). In a script a `<` only opens a tag where an
 * expression can start (after `(`, `=`, `return`, `?`, `:`, `,`, `{`, `>`, `&&`…), not in `a < b` or `Array<T>`.
 */
function scanTags(text: string, from: number, to: number, mode: "vue" | "html" | "jsx", lineOf: (o: number) => number, out: Scan) {
  const re = /<!--|<([A-Za-z][\w.:-]*)/g;
  re.lastIndex = from;
  for (let m = re.exec(text); m && m.index < to; m = re.exec(text)) {
    const at = m.index;
    if (m[0] === "<!--") {
      if (mode === "jsx") continue;
      const end = text.indexOf("-->", at + 4);
      if (end < 0) return;
      re.lastIndex = end + 3;
      continue;
    }
    if (mode === "jsx" && !opensTag(text, at)) continue;
    const tag = m[1];
    const attrsFrom = at + m[0].length;
    const end = attrsEnd(text, attrsFrom, Math.min(to, attrsFrom + 20_000));
    if (end < 0) continue;
    const attrs = readAttrs(text, attrsFrom, end, mode);
    const line = lineOf(at);
    const classes = attrs.filter((a) => (a.name === "class" || a.name === "className") && a.quoted).flatMap((a) => text.slice(a.from, a.to).split(/\s+/).filter(Boolean));
    const selector = `<${tag}${classes.map((c) => "." + c).join("")}>`;
    for (const a of attrs) {
      if (a.name === "style" && a.quoted) scanSheet(text, a.from, a.to, "css", lineOf, out.decls, [selector], { inline: true });
      else if ((a.name === "style" || a.name === "sx") && !a.quoted) {
        // JSX {…} or Vue :style="…": the object literals in the expression.
        for (let i = a.from; i < a.to; i++) {
          if (text[i] === "{") i = parseObject(text, i, a.to, selector, lineOf, out.decls, mode === "jsx") - 1;
          else if (text[i] === '"' || text[i] === "'" || text[i] === "`") {
            const end = text.indexOf(text[i], i + 1);
            i = end < 0 || end >= a.to ? a.to : end;
          }
        }
      }
    }
    if (PLAIN.has(tag)) {
      const clickable = attrs.some((a) => /^(onclick|@click(\..*)?|v-on:click(\..*)?|\(click\))$/i.test(a.name));
      const type = attrs.find((a) => a.name === "type" && a.quoted);
      out.tags.push({ tag, line, clickable, ...(type ? { type: text.slice(type.from, type.to).trim().toLowerCase() } : {}) });
    }
    re.lastIndex = end;
  }
}

function opensTag(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  if (i < 0) return true;
  if ("(=?:,{}[>;&|".includes(text[i])) return !(text[i] === "=" && text[i - 1] === "="); // not `a ==< b`
  return /\breturn$/.test(text.slice(Math.max(0, i - 6), i + 1));
}

/** The offset of the `>` closing a start tag (past quoted values and `{…}`), or -1. */
function attrsEnd(text: string, i: number, to: number): number {
  let depth = 0;
  for (; i < to; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const end = text.indexOf(c, i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (c === "{") i = skipExpr(text, i + 1, to, "}");
    else if (c === ">" && depth === 0) return i;
    else if (c === "<") return -1;
  }
  return -1;
}

type Attr = { name: string; from: number; to: number; quoted: boolean };

/** Attributes between `from` and `to`: `name="v"` (quoted, the inside), `name={…}` / `:name="…"` (an expression), bare names. */
function readAttrs(text: string, from: number, to: number, mode: "vue" | "html" | "jsx"): Attr[] {
  const out: Attr[] = [];
  let i = from;
  while (i < to) {
    while (i < to && /[\s/]/.test(text[i])) i++;
    const m = /^[^\s=>/"'{]+/.exec(text.slice(i, Math.min(to, i + 200)));
    if (!m) {
      i = text[i] === "{" ? skipExpr(text, i + 1, to, "}") + 1 : i + 1;
      continue;
    }
    let name = m[0];
    i += name.length;
    while (i < to && /\s/.test(text[i])) i++;
    if (text[i] !== "=") {
      out.push({ name, from: i, to: i, quoted: false });
      continue;
    }
    i++;
    while (i < to && /\s/.test(text[i])) i++;
    let bound = false;
    if (mode === "vue" && (name.startsWith(":") || name.startsWith("v-bind:"))) {
      name = name.replace(/^(v-bind)?:/, "");
      bound = true;
    }
    if (text[i] === '"' || text[i] === "'") {
      const end = text.indexOf(text[i], i + 1);
      const close = end < 0 || end > to ? to : end;
      out.push({ name, from: i + 1, to: close, quoted: !bound });
      i = close + 1;
    } else if (text[i] === "{") {
      const end = skipExpr(text, i + 1, to, "}");
      out.push({ name, from: i + 1, to: end, quoted: false });
      i = end + 1;
    } else {
      const v = /^[^\s>]+/.exec(text.slice(i, to));
      out.push({ name, from: i, to: i + (v?.[0].length ?? 0), quoted: true });
      i += v?.[0].length ?? 1;
    }
  }
  return out;
}
