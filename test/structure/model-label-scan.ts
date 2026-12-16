/**
 * Finds places that show a model ID as it is: a model field (`x.model`, `model`) put into displayed text
 * (a Vue `{{ }}`, a template literal's `${ }`, an `[…].join(…)` of parts, an option's `label:` /
 * `hint:`, a shown attribute like `:title`) without going through the one
 * helper (`modelLabel` on the web, `modelLabel` / `modelDisplayName` on the server): a model passed to
 * any function is left to that function. A model used as a
 * condition (`x.model ? … : …`, `x.model && …`, `=== x.model`) or as an object key is not shown. An AI a record keeps
 * as one line of text (`x.writerAi`, `x.checker_ai`: “<backend> · <model>” by ID) counts as a model: it is shown
 * by the name the response gave it (`aiTextLabel`).
 *
 * Shown with a model on the same line (its ID, or its name as `x.modelLabel`), a backend's ID (`x.profile`, `profileId`, `x.profile_id`,
 * `x.agent_profile`, `x.backend`, `x.defaultBackend`, `x.agent`, `profile.id`) goes through its helper too (`aiLine` / `backendLabel`), so the line
 * says how the backend runs (“Codex (CLI)”), not `codex-cli`. Where a backend is chosen or shown on its own (`backendAlone`:
 * the AI pickers, the review pages, the chat commands that pick a backend), it is looked for with no model beside it too.
 */
export type Hit = { line: number; text: string };

const TOKEN = /(?<![\w$.])(?:[\w$]+(?:\]|\))?(?:\?\.|!?\.))*(?:model|[a-z][\w$]*(?:Ai|_ai))(?![\w$])/g;
const BACKEND = /(?<![\w$.])(?:[\w$]+(?:\]|\))?(?:\?\.|!?\.))*(?:profile|profileId|profile_id|agentProfile|agent_profile|backend|[a-z][\w$]*Backend|agent)(?:\??\.id)?(?![\w$])/g;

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
  for (const m of code.matchAll(/(?<![\w$.])(?:label|hint|title|text|summary)\s*:\s*(?!:)/g)) {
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
 * brackets first (an array of parts), or not in a call at all.
 */
function callee(code: string, from: number, at: number) {
  let depth = 0;
  for (let i = at - 1; i >= from; i--) {
    const c = code[i];
    if (c === ")" || c === "]" || c === "}") depth++;
    else if (c === "(" || c === "[" || c === "{") {
      if (depth) { depth--; continue; }
      // An object literal is looked through: `aiLine({ model: x.model })` passes the model to aiLine.
      if (c === "{") continue;
      const before = code.slice(Math.max(from, i - 60), i);
      // `names?.[x.model]`, `table[x.model]`: a lookup by the ID, not the ID shown.
      if (c === "[") return /(?:[\w$\])]|\?\.)\s*$/.test(before) ? "[]" : "";
      if (c !== "(") return "";
      // `((m) => …)(x.model)`: the function right before decides, as any other.
      if (/\)\s*$/.test(before)) return "()";
      return /([\w$]+)\s*$/.exec(before)?.[1] ?? "";
    }
  }
  return "";
}

const blank = (m: string) => m.replace(/[^\n]/g, " ");
function stripComments(code: string) {
  return code
    // A list key is not shown.
    .replace(/\s:key="[^"]*"/g, blank)
    // `a.list[0].model` reads as one path.
    .replace(/\[\d+\]/g, (m) => "_".repeat(m.length))
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/^(\s*)\/\/.*$/gm, blank);
}

/**
 * A line that shows a model ID on purpose (a filter's value, the ID beside its name, a selector, a phone's
 * model) says so with `model-id-ok` in a comment on it or on the line before.
 */
const MARK = "model-id-ok";

/** `x.model || y ? a : b`: an `||` that ends in a ternary's `?` is a condition, not a fallback that is shown. */
function orCondition(code: string, at: number, to: number) {
  if (!/^\s*\|\|/.test(code.slice(at, at + 8))) return false;
  let depth = 0;
  for (let i = at; i < to; i++) {
    const c = code[i];
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) { if (!depth) return false; depth--; }
    else if (!depth && (c === "," || c === ";" || c === ":" || c === "`")) return false;
    else if (!depth && c === "?" && code[i + 1] !== "?" && code[i + 1] !== "." && code[i - 1] !== "?") return true;
  }
  return false;
}

/** What a quoted string says is text, not a field: blanked inside scripts (a Vue template's quotes are attribute values). */
const blankStrings = (code: string) => code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (m) => m[0] + " ".repeat(m.length - 2) + m[0]);
function withoutStrings(code: string) {
  // A .ts file is all script; a .vue file (or a template fragment) only inside <script>.
  if (!/<script[\s>]/.test(code) && !/^\s*</.test(code)) return blankStrings(code);
  return code.replace(/(<script[^>]*>)([\s\S]*?)(<\/script>)/g, (_, open: string, body: string, close: string) => open + blankStrings(body) + close);
}

/** A model on the line: its ID, or the name a response or a helper gave it (`x.modelLabel`, `x.modelName`, `modelDisplayName(…)`). */
const ONE_MODEL = /(?<![\w$])(?:model|modelLabel|modelName|modelDisplayName)(?![\w$])/;
function withModel(code: string, at: number) {
  return ONE_MODEL.test(code.slice(code.lastIndexOf("\n", at - 1) + 1, code.indexOf("\n", at) < 0 ? code.length : code.indexOf("\n", at)));
}

/** `backendAlone`: a file where backends are chosen or shown on their own, so one counts with no model beside it. */
export function scanModelIds(source: string, opts: { backendAlone?: boolean } = {}): Hit[] {
  const code = withoutStrings(stripComments(source));
  const lines = source.split("\n");
  const seen = new Set<number>();
  const hits: Hit[] = [];
  for (const [from, to] of contexts(code)) {
    const part = code.slice(from, to);
    // A backend counts when a model is on its line: a template literal's `${…}` parts are one line's text together.
    const tokens = [...part.matchAll(TOKEN), ...[...part.matchAll(BACKEND)].filter((m) => opts.backendAlone || withModel(code, from + m.index!))];
    for (const m of tokens) {
      const at = from + m.index!;
      if (seen.has(at)) continue;
      const after = code.slice(at + m[0].length, at + m[0].length + 12);
      const before = code.slice(Math.max(0, at - 12), at);
      // A key, a call, a property of the model, a condition or a comparison: not the shown text.
      if (/^\s*(?::(?!:)|\(|\??\.|=(?!=)|===|!==|==|!=|&&|\?(?![?.]))/.test(after)) continue;
      if (/(?:!|===|!==|==|!=|typeof\s)\s*$/.test(before)) continue;
      if (orCondition(code, at + m[0].length, to)) continue;
      // A bare word inside a string ("model", "profile"), not a field.
      if (/^[\w$]+$/.test(m[0]) && /["'`]$/.test(before) && /^["'`]/.test(after)) continue;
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
