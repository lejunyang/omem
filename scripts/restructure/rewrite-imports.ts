import { posix } from "node:path";
import ts from "typescript";

const mocks = new Set(["mock", "unmock", "doMock", "doUnmock", "importActual", "importMock"]);

function importMeta(node: ts.Node, field: string) {
  return ts.isPropertyAccessExpression(node) && node.name.text === field &&
    ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
}

function loadsModule(callee: ts.Expression) {
  if (callee.kind === ts.SyntaxKind.ImportKeyword || importMeta(callee, "resolve")) return true;
  if (ts.isIdentifier(callee)) return callee.text === "require";
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression)) return false;
  const owner = callee.expression.text;
  return owner === "require" && callee.name.text === "resolve" ||
    (owner === "vi" || owner === "vitest") && mocks.has(callee.name.text);
}

// A worker entry point often names both the source (.ts) and its compiled sibling (.js).
function destination(path: string, moved: ReadonlyMap<string, string>) {
  if (moved.has(path)) return moved.get(path);
  if (path.endsWith(".js")) {
    // Scripts outside dist/ (e.g. upgrades) load the JS from the just-built tree.
    const prefix = path.startsWith("dist/src/") ? "dist/" : "";
    const source = path.slice(prefix.length, -3) + ".ts";
    const next = moved.get(source);
    return next && prefix + next.replace(/\.ts$/, ".js");
  }
  // Vite imports types from src without extensions. Preserve that spelling.
  const direct = moved.get(path + ".ts");
  if (direct) return direct.replace(/\.ts$/, "");
  return moved.get(path + "/index.ts")?.replace(/\/index\.ts$/, "").replace(/\.ts$/, "");
}

// A plugin's skills may be addressed by a template URL whose last segments are dynamic.
function pluginDirectory(path: string, moved: ReadonlyMap<string, string>) {
  const root = /^plugins\/[^/]+\//.exec(path)?.[0];
  const manifest = root && moved.get(root + "plugin.yaml");
  if (root && manifest) return posix.join(posix.dirname(manifest), path.slice(root.length));
}

export function rebasePath(file: string, text: string, moved: ReadonlyMap<string, string>, url = false) {
  const before = posix.dirname(file), after = posix.dirname(moved.get(file) ?? file);
  const path = text.split(/[?#]/, 1)[0];
  if (!path || (url ? /^(?:\/|[a-z][\w+.-]*:)/i.test(path) : !/^\.\.?\//.test(path))) return;
  const oldTarget = posix.join(before, path);
  const target = (path.endsWith("/") ? pluginDirectory(oldTarget, moved) : destination(oldTarget, moved)) ?? oldTarget;
  if (posix.relative(before, oldTarget) === posix.relative(after, target)) return;
  let next = posix.relative(after, target) || ".";
  if (!/^\.\.?(?:\/|$)/.test(next)) next = "./" + next;
  if (path.endsWith("/")) next += "/";
  return next + text.slice(path.length);
}

/** Both file and the keys of moved are repo-relative paths before this batch. Only edit literal contents. */
export function rewriteImports(file: string, source: string, moved: ReadonlyMap<string, string>): string {
  const before = posix.dirname(file), after = posix.dirname(moved.get(file) ?? file);
  // Skip parsing unrelated files. URLs relative to import.meta.url need not start with "./".
  if (before === after && !source.includes("import.meta")) {
    let candidate = false;
    for (const match of source.matchAll(/["'`](\.\.?\/[^"'`?#\r\n]+)/g)) {
      // A directory literal may be the first half of a split import.
      if (match[1].endsWith("/") || destination(posix.join(before, match[1]), moved)) { candidate = true; break; }
    }
    if (!candidate) return source;
  }

  const sf = ts.createSourceFile(file.endsWith(".vue") ? file + ".ts" : file, source, ts.ScriptTarget.Latest);
  const edits: { start: number; end: number; path: string }[] = [];
  const pathHelpers = new Set<string>();
  if (before !== after && source.includes("import.meta.dirname")) {
    for (const statement of sf.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
          !["node:path", "path"].includes(statement.moduleSpecifier.text)) continue;
      const names = statement.importClause?.namedBindings;
      if (!names || !ts.isNamedImports(names)) continue;
      for (const spec of names.elements) {
        if (["join", "resolve"].includes((spec.propertyName ?? spec.name).text)) pathHelpers.add(spec.name.text);
      }
    }
  }
  for (const ref of sf.referencedFiles) {
    const path = rebasePath(file, ref.fileName, moved);
    if (path) edits.push({ start: ref.pos, end: ref.end, path });
  }
  function rewrite(node: ts.Node | undefined, url = false) {
    if (!node) return;
    if (ts.isConditionalExpression(node)) {
      rewrite(node.whenTrue, url);
      rewrite(node.whenFalse, url);
      return;
    }
    // Web tests keep the web client out of the root NodeNext project with import("dir/" + "file.ts").
    // Keep two literals and their intervening comments, even when both files move.
    if (!url && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken &&
        ts.isStringLiteralLike(node.left) && ts.isStringLiteralLike(node.right) &&
        node.left.text.endsWith("/") && node.right.text && !node.right.text.includes("/")) {
      const next = rebasePath(file, node.left.text + node.right.text, moved);
      if (!next) return;
      const split = next.lastIndexOf("/") + 1;
      edits.push({ start: node.left.getStart(sf) + 1, end: node.left.end - 1, path: next.slice(0, split) });
      edits.push({ start: node.right.getStart(sf) + 1, end: node.right.end - 1, path: next.slice(split) });
      return;
    }
    // A template URL may point into a shared resource directory. Only rebase a complete
    // static directory prefix, leaving substitutions and the rest of the URL intact.
    const head = url && ts.isTemplateExpression(node) ? node.head : undefined;
    if (head && (!head.text.endsWith("/") || /[?#]/.test(head.text) || head.rawText !== head.text)) return;
    const literal = head ?? (ts.isStringLiteralLike(node) ? node : undefined);
    if (!literal) return;
    const path = rebasePath(file, literal.text, moved, url);
    if (path) edits.push({ start: literal.getStart(sf) + 1, end: literal.end - (head ? 2 : 1), path });
  }

  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) rewrite(node.moduleSpecifier);
    else if (ts.isModuleDeclaration(node)) rewrite(node.name);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) rewrite(node.argument.literal);
    else if (ts.isExternalModuleReference(node)) rewrite(node.expression);
    else if (ts.isCallExpression(node) && loadsModule(node.expression)) rewrite(node.arguments[0]);
    else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && pathHelpers.has(node.expression.text) &&
      node.arguments[0] && importMeta(node.arguments[0], "dirname") && node.arguments[1] &&
      ts.isStringLiteralLike(node.arguments[1])) rewrite(node.arguments[1], true);
    else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" &&
      node.arguments?.[1] && importMeta(node.arguments[1], "url")) rewrite(node.arguments[0], true);
    ts.forEachChild(node, visit);
  }
  visit(sf);
  for (const { start, end, path } of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + path + source.slice(end);
  }
  return source;
}
