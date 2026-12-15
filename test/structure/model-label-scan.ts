/**
 * Finds places that show a model ID as it is: a model field (`x.model`, `model`) put into displayed text
 * (a Vue `{{ }}`, a template literal's `${ }`, an `[…].join(…)` of parts, an option's `label:` /
 * `hint:`, a shown attribute like `:title`) without going through the one
 * helper (`modelLabel` on the web, `modelLabel` / `modelDisplayName` on the server): a model passed to
 * any function is left to that function. A model used as a
 * condition (`x.model ? … : …`, `x.model && …`, `=== x.model`) or as an object key is not shown.
 */
export type Hit = { line: number; text: string };

const TOKEN = /(?<![\w$.])(?:[\w$]+(?:\]|\))?(?:\?\.|!?\.))*model(?![\w$])/g;

/** `{{ … }}` bodies, `${ … }` bodies (balanced), and the parts of `[ … ].join(` / `[ … ].filter(Boolean).join(`. */
function contexts(code: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of code.matchAll(/\{\{([\s\S]*?)\}\}/g)) out.push([m.index! + 2, m.index! + m[0].length - 2]);
  for (let i = code.indexOf("${"); i >= 0; i = code.indexOf("${", i + 2)) {
    let depth = 1, j = i + 2;
    for (; j < code.length && depth; j++) depth += code[j] === "{" ? 1 : code[j] === "}" ? -1 : 0;
    out.push([i + 2, j - 1]);
  }
  for (const m of code.matchAll(/\]\s*(?:\.filter\(Boolean\)\s*)?\.join\(/g)) {
    let depth = 1, j = m.index! - 1;
    for (; j >= 0 && depth; j--) depth += code[j] === "]" ? 1 : code[j] === "[" ? -1 : 0;
    if (!depth) out.push([j + 2, m.index!]);
  }
  // An option's or a notice's shown fields (`label: …`, `hint: …`), and a page's shown attributes (`:title="…"`).
  for (const m of code.matchAll(/(?<![\w$.])(?:label|hint|title|text|detail|summary)\s*:\s*(?!:)/g)) {
    let depth = 0, j = m.index! + m[0].length;
    for (; j < code.length; j++) {
      const c = code[j];
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) { if (!depth) break; depth--; }
      else if ((c === "," || c === "\n" || c === ";") && !depth) break;
    }
    out.push([m.index! + m[0].length, j]);
  }
  for (const m of code.matchAll(/\s:(?:title|label|hint|aria-label|placeholder)="([^"]*)"/g)) out.push([m.index! + m[0].length - 1 - m[1].length, m.index! + m[0].length - 1]);
  return out;
}

/**
 * The function whose argument list the position is in, within the context's start: "" when it is in
 * brackets or braces first (an array of parts, an object), or not in a call at all.
 */
function callee(code: string, from: number, at: number) {
  let depth = 0;
  for (let i = at - 1; i >= from; i--) {
    const c = code[i];
    if (c === ")" || c === "]" || c === "}") depth++;
    else if (c === "(" || c === "[" || c === "{") {
      if (depth) { depth--; continue; }
      if (c !== "(") return "";
      return /([\w$]+)\s*$/.exec(code.slice(Math.max(from, i - 60), i))?.[1] ?? "";
    }
  }
  return "";
}

const blank = (m: string) => m.replace(/[^\n]/g, " ");
function stripComments(code: string) {
  return code
    // A list key is not shown.
    .replace(/\s:key="[^"]*"/g, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/^(\s*)\/\/.*$/gm, blank);
}

/**
 * A line that shows a model ID on purpose (a filter's value, the ID beside its name, a selector, a phone's
 * model) says so with `model-id-ok` in a comment on it or on the line before.
 */
const MARK = "model-id-ok";

export function scanModelIds(source: string): Hit[] {
  const code = stripComments(source);
  const lines = source.split("\n");
  const seen = new Set<number>();
  const hits: Hit[] = [];
  for (const [from, to] of contexts(code)) {
    const part = code.slice(from, to);
    for (const m of part.matchAll(TOKEN)) {
      const at = from + m.index!;
      if (seen.has(at)) continue;
      const after = code.slice(at + m[0].length, at + m[0].length + 12);
      const before = code.slice(Math.max(0, at - 12), at);
      // A key, a call, a property of the model, a condition or a comparison: not the shown text.
      if (/^\s*(?::(?!:)|\(|\.|=(?!=)|===|!==|==|!=|&&|\?(?![?.]))/.test(after)) continue;
      if (/(?:!|===|!==|==|!=|typeof\s)\s*$/.test(before)) continue;
      // Inside a string ("model"), not a field.
      if (/["'`]$/.test(before) && /^["'`]/.test(after)) continue;
      // An argument: the helper names it, any other function decides what it shows (a lookup, a wrapper).
      if (callee(code, from, at)) continue;
      seen.add(at);
      const line = code.slice(0, at).split("\n").length;
      if (lines[line - 1].includes(MARK) || lines[line - 2]?.includes(MARK)) continue;
      hits.push({ line, text: lines[line - 1].trim().slice(0, 160) });
    }
  }
  return hits.sort((a, b) => a.line - b.line);
}
