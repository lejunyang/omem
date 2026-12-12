// Move tool definitions (top-level `def({ name: "…" })` blocks) out of one file into a module's own file
// (docs/v2/restructure.md §4, §11 phase 2). Text is moved as it is; the script writes the imports the new
// file needs, re-points relative specifiers, and prunes the imports the old file no longer uses.
//
//   node scripts/restructure/move-tools.ts --from src/agents/tools.ts --to src/loops/uidesign/tools/spec.ts \
//     --match '^uidesign_spec' --module uidesign [--with helperA,helperB] [--dry]
//
// --module names the built-in module the tools now belong to: the new file gets `const def = moduleDef("<id>")`,
// so the tools follow the module's switch (src/kernel/modules/switch.ts). Leave it out for always-on tools.
// --register keeps the registration calls in place. Supply one exported function name per contiguous
// group of tools, separated by commas. This preserves order even with other tools between the groups.
//
// --with moves top-level helpers of the old file along (only when nothing left behind uses them).
// A top-level name the moved code needs and that stays behind must be importable: add it to PROVIDED,
// or export it from where it lives and list it there. The script refuses rather than guess.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, posix } from "node:path";
import ts from "typescript";

/** Top-level names of src/agents/tools.ts that moved code may import, and where from. */
const PROVIDED: Record<string, { from: string; type?: boolean }> = {
  def: { from: "src/kernel/tools/registry.ts" },
  tools: { from: "src/kernel/tools/registry.ts" },
  Tool: { from: "src/kernel/tools/registry.ts", type: true },
  ToolContext: { from: "src/kernel/tools/context.ts", type: true },
  space: { from: "src/kernel/tools/scope.ts" },
  canRead: { from: "src/kernel/tools/scope.ts" },
  inScope: { from: "src/kernel/tools/scope.ts" },
  writeSpace: { from: "src/kernel/tools/scope.ts" },
  codeSpace: { from: "src/kernel/tools/scope.ts" },
  runThread: { from: "src/kernel/tools/scope.ts" },
};

type Imported = { from: string; type: boolean; kind: "named" | "default" | "namespace"; original?: string };

const arg = (name: string) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const from = arg("from"), to = arg("to"), match = arg("match");
if (!from || !to || !match) { console.error("用法：node scripts/restructure/move-tools.ts --from <文件> --to <新文件> --match <工具名正则> [--module 模块id] [--with 函数名,…] [--register 登记函数名,…] [--dry]"); process.exit(1); }
const withNames = new Set((arg("with") ?? "").split(",").filter(Boolean));
const moduleId = arg("module");
const register = process.argv.includes("--register") ? (arg("register") ?? "").split(",") : undefined;
const dry = process.argv.includes("--dry");
const pattern = new RegExp(match);

const text = readFileSync(from, "utf8");
const sf = ts.createSourceFile(from, text, ts.ScriptTarget.Latest, true);

/** Resolve a relative specifier of `file` to a repo path, and back to a specifier as seen from `other`. */
const resolveFrom = (file: string, spec: string) => posix.normalize(posix.join(posix.dirname(file), spec));
const specifierFor = (file: string, target: string) => { const r = posix.relative(posix.dirname(file), target); return r.startsWith(".") ? r : `./${r}`; };

/** An identifier that refers to a binding (not a property name, a key or a label). */
function isReference(node: ts.Identifier) {
  const p = node.parent;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return false;
  if (ts.isQualifiedName(p) && p.right === node) return false;
  if ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p) || ts.isPropertyDeclaration(p) || ts.isEnumMember(p)) && p.name === node) return false;
  if (ts.isBindingElement(p) && p.propertyName === node) return false;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return false;
  return true;
}
function references(node: ts.Node, into = new Set<string>()) {
  if (ts.isIdentifier(node) && isReference(node)) into.add(node.text);
  ts.forEachChild(node, (c) => { references(c, into); });
  return into;
}

// What the old file imports and declares at top level.
const imports = new Map<string, Imported>();
const declared = new Map<string, ts.Statement>();
const picked: ts.Statement[] = [];
const names: string[] = [];
for (const st of sf.statements) {
  if (ts.isImportDeclaration(st) && st.importClause && ts.isStringLiteral(st.moduleSpecifier)) {
    const c = st.importClause, spec = st.moduleSpecifier.text;
    if (c.name) imports.set(c.name.text, { from: spec, type: c.isTypeOnly, kind: "default" });
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) imports.set(c.namedBindings.name.text, { from: spec, type: c.isTypeOnly, kind: "namespace" });
    if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const e of c.namedBindings.elements) imports.set(e.name.text, { from: spec, type: c.isTypeOnly || e.isTypeOnly, kind: "named", original: e.propertyName?.text });
  } else if (ts.isFunctionDeclaration(st) && st.name) declared.set(st.name.text, st);
  else if (ts.isVariableStatement(st)) { for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name)) declared.set(d.name.text, st); }
  else if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) declared.set(st.name.text, st);
  else if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && ts.isIdentifier(st.expression.expression) && st.expression.expression.text === "def") {
    const obj = st.expression.arguments[0];
    const prop = obj && ts.isObjectLiteralExpression(obj) ? obj.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === "name") : undefined;
    const name = prop && ts.isPropertyAssignment(prop) && ts.isStringLiteralLike(prop.initializer) ? prop.initializer.text : "";
    if (name && pattern.test(name)) { picked.push(st); names.push(name); }
  }
}
if (!picked.length) { console.error(`没有名字匹配 ${match} 的工具`); process.exit(1); }
for (const n of withNames) { const st = declared.get(n); if (!st) { console.error(`--with ${n}：${from} 顶层没有这个名字`); process.exit(1); } if (!picked.includes(st)) picked.push(st); }
picked.sort((a, b) => a.pos - b.pos);

// A statement's text with the comment block right above it; blank lines before that stay behind.
function span(st: ts.Statement) {
  const lead = text.slice(st.getFullStart(), st.getStart());
  const keep = lead.lastIndexOf("\n\n"), windows = lead.lastIndexOf("\n\r\n");
  const offset = Math.max(keep < 0 ? 0 : keep + 2, windows < 0 ? 0 : windows + 3);
  return { start: st.getFullStart() + (offset || lead.search(/\S|$/)), end: st.end };
}

// What the moved code needs.
const moved = new Set(picked);
const needImports = new Map<string, Imported>();
const needProvided = new Set<string>();
const missing = new Set<string>();
for (const st of picked) for (const id of references(st)) {
  const decl = declared.get(id);
  if (decl && moved.has(decl)) continue;
  if (decl) { if (PROVIDED[id]) needProvided.add(id); else missing.add(id); }
  else if (imports.has(id)) needImports.set(id, imports.get(id)!);
}
// `def` is imported by the old file since the registry moved to the kernel: a module's file takes moduleDef instead.
const viaModule = !!moduleId && (needProvided.has("def") || needImports.has("def"));
if (viaModule) { needProvided.delete("def"); needImports.set("def", { from: specifierFor(from, PROVIDED.def.from), type: false, kind: "named", original: undefined }); }
if (missing.size) { console.error(`搬走的代码用到了留在 ${from} 顶层的名字，先让它们能被引入（加进 PROVIDED，或用 --with 一起搬）：${[...missing].join("、")}`); process.exit(1); }
// A helper moved along must not be needed by what stays.
const staying = sf.statements.filter((st) => !moved.has(st));
const stillUsed = new Set<string>();
for (const st of staying) references(st, stillUsed);
const orphaned = [...withNames].filter((n) => stillUsed.has(n));
if (orphaned.length) { console.error(`--with 的名字留下的代码还在用：${orphaned.join("、")}`); process.exit(1); }

// The moved text, with relative specifiers inside it (dynamic imports, import types) re-pointed.
function movedText(st: ts.Statement) {
  const { start, end } = span(st);
  const edits: { at: number; end: number; text: string }[] = [];
  const visit = (n: ts.Node) => {
    const lit = ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword ? n.arguments[0]
      : ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) ? n.argument.literal : undefined;
    if (lit && ts.isStringLiteralLike(lit) && /^\.\.?\//.test(lit.text)) edits.push({ at: lit.getStart() + 1, end: lit.end - 1, text: specifierFor(to!, resolveFrom(from!, lit.text)) });
    ts.forEachChild(n, visit);
  };
  visit(st);
  let out = text.slice(start, end);
  for (const e of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, e.at - start) + e.text + out.slice(e.end - start);
  return out;
}

// The new file's imports, grouped by module.
type Line = { values: string[]; types: string[]; ns?: string; def?: string; typeOnlyNs?: boolean };
const lines = new Map<string, Line>();
const lineOf = (spec: string) => lines.get(spec) ?? lines.set(spec, { values: [], types: [] }).get(spec)!;
for (const [name, imp] of needImports) {
  const spec = /^\.\.?\//.test(imp.from) ? specifierFor(to, resolveFrom(from, imp.from)) : imp.from;
  const l = lineOf(spec);
  if (imp.kind === "namespace") { l.ns = name; l.typeOnlyNs = imp.type; }
  else if (imp.kind === "default") l.def = name;
  else (imp.type ? l.types : l.values).push(viaModule && name === "def" ? "moduleDef" : imp.original ? `${imp.original} as ${name}` : name);
}
for (const name of needProvided) { const p = PROVIDED[name]; (p.type ? lineOf(specifierFor(to, p.from)).types : lineOf(specifierFor(to, p.from)).values).push(name); }
const header: string[] = [];
for (const [spec, l] of lines) {
  if (l.ns) header.push(`import ${l.typeOnlyNs ? "type " : ""}* as ${l.ns} from "${spec}";`);
  const named = [...l.values, ...l.types.map((t) => `type ${t}`)];
  if (l.def || l.values.length) header.push(`import ${[l.def, named.length ? `{ ${named.join(", ")} }` : ""].filter(Boolean).join(", ")} from "${spec}";`);
  else if (l.types.length) header.push(`import type { ${l.types.join(", ")} } from "${spec}";`);
}
const calls = new Map<ts.Statement, string>();
let body = picked.map(movedText).join("\n\n");
if (register) {
  const groups: ts.Statement[][] = [];
  let group: ts.Statement[] | undefined;
  for (const st of sf.statements) {
    if (!moved.has(st)) { group = undefined; continue; }
    if (!ts.isExpressionStatement(st)) continue;
    if (!group) { group = []; groups.push(group); }
    group.push(st);
  }
  if (register.length !== groups.length) throw new Error(`选中了 ${groups.length} 段工具，--register 需要同样多的函数名`);
  const helpers = picked.filter(st => !ts.isExpressionStatement(st));
  const blocks = groups.map((statements, i) => {
    const name = register[i];
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, name);
    if (scanner.scan() !== ts.SyntaxKind.Identifier || scanner.getTextPos() !== name.length ||
        name === "arguments" || name === "eval" || register.indexOf(name) !== i || declared.has(name) || imports.has(name)) {
      throw new Error(`登记函数名称无效或已占用：${name}`);
    }
    calls.set(statements[0], `${name}();`);
    const content = statements.map(movedText).join("\n\n");
    // Only add indentation to code. Line breaks in descriptions and template strings are data.
    const source = ts.createSourceFile(to!, content, ts.ScriptTarget.Latest);
    const literalLines = new Set<number>();
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
        const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
        const end = source.getLineAndCharacterOfPosition(node.end).line;
        for (let n = start + 1; n <= end; n++) literalLines.add(n);
      } else ts.forEachChild(node, visit);
    };
    visit(source);
    const indented = content.split("\n").map((line, n) => !line.trim() || literalLines.has(n) ? line : "  " + line);
    return `export function ${name}() {\n${indented.join("\n")}\n}`;
  });
  body = [...helpers.map(movedText), ...blocks].join("\n\n");
}
const created = !existsSync(to);
const target = created ? `${header.join("\n")}\n\n${viaModule ? `const def = moduleDef("${moduleId}");\n\n` : ""}${body}\n` : "";
if (!created) { console.error(`${to} 已经存在：换一个文件名，或先手工合并`); process.exit(1); }

// The old file without the moved statements, then without the imports nothing uses any more.
let rest = text;
for (const st of [...picked].sort((a, b) => b.pos - a.pos)) {
  const { start, end } = span(st);
  const call = calls.get(st);
  rest = call ? rest.slice(0, start) + call + rest.slice(end)
    : rest.slice(0, start).replace(/(?:\r?\n)*$/, "\n") + rest.slice(end).replace(/^(?:\r?\n)+/, "\n");
}
const restSf = ts.createSourceFile(from, rest, ts.ScriptTarget.Latest, true);
const used = new Set<string>();
for (const st of restSf.statements) if (!ts.isImportDeclaration(st)) references(st, used);
const drops: { start: number; end: number; text: string }[] = [];
const dropped: string[] = [];
for (const st of restSf.statements) {
  if (!ts.isImportDeclaration(st) || !st.importClause) continue;
  const c = st.importClause;
  const keepDefault = !!c.name && used.has(c.name.text);
  const ns = c.namedBindings && ts.isNamespaceImport(c.namedBindings) ? c.namedBindings : undefined;
  const named = c.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : undefined;
  const keepNamed = named?.filter((e) => used.has(e.name.text)) ?? [];
  const keepNs = !!ns && used.has(ns.name.text);
  const gone = [c.name && !keepDefault ? c.name.text : "", ns && !keepNs ? ns.name.text : "", ...(named?.filter((e) => !used.has(e.name.text)).map((e) => e.name.text) ?? [])].filter(Boolean);
  if (!gone.length) continue;
  dropped.push(...gone);
  if (!keepDefault && !keepNs && !keepNamed.length) { drops.push({ start: st.getFullStart(), end: st.end, text: "" }); continue; }
  const parts = [keepDefault ? c.name!.text : "", keepNs ? `* as ${ns!.name.text}` : "", keepNamed.length ? `{ ${keepNamed.map((e) => e.getText()).join(", ")} }` : ""].filter(Boolean);
  drops.push({ start: st.getStart(), end: st.end, text: `import ${c.isTypeOnly ? "type " : ""}${parts.join(", ")} from ${st.moduleSpecifier.getText()};` });
}
for (const d of drops.sort((a, b) => b.start - a.start)) rest = rest.slice(0, d.start) + d.text + rest.slice(d.end);
if (register) {
  const updated = ts.createSourceFile(from, rest, ts.ScriptTarget.Latest);
  const lastImport = updated.statements.filter(ts.isImportDeclaration).at(-1);
  const at = lastImport?.end ?? updated.statements[0]?.getStart(updated) ?? rest.length;
  const entry = `import { ${register.join(", ")} } from "${specifierFor(from, to)}";`;
  rest = rest.slice(0, at) + (lastImport ? "\n" + entry : entry + "\n") + rest.slice(at);
}

console.log(`${names.length} 个工具：${names.join("、")}${withNames.size ? `；一起搬的：${[...withNames].join("、")}` : ""}`);
console.log(`${to}：${target.split("\n").length} 行；${from}：${text.split("\n").length} → ${rest.split("\n").length} 行；不再用的引入 ${dropped.length} 个${dropped.length ? `（${dropped.join("、")}）` : ""}`);
if (!dry) {
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, target);
  writeFileSync(from, rest);
  if (!register) console.log(`记得让 ${from}（或模块的 tools/index.ts）引入 ${to}，再跑 tsc`);
}
