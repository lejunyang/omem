import { posix } from "node:path";
import ts from "typescript";

export function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  return node;
}

interface Binding { target?: string; name: string; alias: boolean; node?: ts.Node }
/** `reexports`：`export { a as b } from "./x.ts"` 记 b → x.ts 的 a；不带 from 的 `export { a as b }` 记 b → 本文件的 a。`stars`：`export * from` 的目标。 */
export interface FileInfo {
  file: string; ast: ts.SourceFile; imports: Map<string, Binding>; scopes: Map<ts.Node, Map<string, ts.Node>>; exports: Map<string, ts.Node>;
  reexports: Map<string, { target: string; name: string }>; stars: string[];
}

/** 词法绑定用于防止同名参数被当成数据库入口；不追动态导入和别名。 */
export function indexFile(file: string, text: string): FileInfo {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const info: FileInfo = { file, ast, imports: new Map(), scopes: new Map(), exports: new Map(), reexports: new Map(), stars: [] };
  const resolve = (raw: string) => raw.startsWith(".") ? posix.normalize(posix.join(posix.dirname(file), raw)) : raw;
  const bind = (scope: ts.Node, name: ts.BindingName, node: ts.Node) => {
    if (ts.isIdentifier(name)) {
      if (!info.scopes.has(scope)) info.scopes.set(scope, new Map());
      info.scopes.get(scope)!.set(name.text, node);
    } else for (const element of name.elements) if (ts.isBindingElement(element)) bind(scope, element.name, ts.isIdentifier(element.name) ? element : node);
  };
  ts.forEachChild(ast, function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      const target = resolve(node.moduleSpecifier.text);
      const clause = node.importClause;
      if (clause?.name) info.imports.set(clause.name.text, { target, name: "default", alias: false });
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const item of clause.namedBindings.elements) {
        if (!item.isTypeOnly) info.imports.set(item.name.text, { target, name: (item.propertyName ?? item.name).text, alias: !!item.propertyName && item.propertyName.text !== item.name.text });
      }
      else if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) info.imports.set(clause.namedBindings.name.text, { target, name: "*", alias: false });
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      const target = node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier) ? resolve(node.moduleSpecifier.text) : file;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const item of node.exportClause.elements) if (!item.isTypeOnly) info.reexports.set(item.name.text, { target, name: (item.propertyName ?? item.name).text });
      } else if (!node.exportClause && target !== file) info.stars.push(target);
    }
    if (ts.isVariableDeclaration(node)) {
      let scope: ts.Node = node.parent;
      const blockScoped = !!(ts.isVariableDeclarationList(scope) && scope.flags & ts.NodeFlags.BlockScoped);
      while (!ts.isSourceFile(scope) && !ts.isFunctionLike(scope) && !(blockScoped && (ts.isBlock(scope) || ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)))) scope = scope.parent;
      bind(scope, node.name, node);
      if (scope === ast && ts.isIdentifier(node.name)) info.exports.set(node.name.text, node);
    }
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) {
      let scope = node.parent;
      while (!ts.isSourceFile(scope) && !ts.isBlock(scope)) scope = scope.parent;
      bind(scope, node.name, node);
      if (scope === ast) info.exports.set(node.name.text, node);
    }
    if (ts.isParameter(node)) bind(node.parent, node.name, node);
    if (ts.isCatchClause(node) && node.variableDeclaration) bind(node, node.variableDeclaration.name, node.variableDeclaration);
    ts.forEachChild(node, visit);
  });
  return info;
}
export function local(info: FileInfo, node: ts.Node, name: string): ts.Node | undefined {
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    const found = info.scopes.get(at)?.get(name);
    if (found) return found;
  }
}
/** `import("<字符串常量>")` 的目标；参数算不出时返回 undefined。 */
export function importTarget(info: FileInfo, node: ts.Expression | undefined): string | undefined {
  if (!node) return;
  node = unwrap(node);
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
  const arg = node.arguments[0];
  if (!arg || !ts.isStringLiteralLike(arg)) return;
  return arg.text.startsWith(".") ? posix.normalize(posix.join(posix.dirname(info.file), arg.text)) : arg.text;
}
/** 解构出来的名字所在的变量声明（嵌套解构也往上找）。 */
export function rootDeclaration(node: ts.Node): ts.Node {
  while (ts.isBindingElement(node)) node = node.parent.parent;
  return node;
}
/** `import("<字符串常量>").then(m => …)` / `.then(({ f }) => …)` 的回调参数：返回模块目标。 */
export function thenModule(info: FileInfo, parameter: ts.Node): string | undefined {
  if (!ts.isParameter(parameter)) return;
  const callback = parameter.parent;
  if (!(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) || callback.parameters[0] !== parameter) return;
  const call = callback.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== callback || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "then") return;
  return importTarget(info, call.expression.expression);
}
export function binding(info: FileInfo, node: ts.Expression): Binding | undefined {
  node = unwrap(node);
  if (ts.isIdentifier(node)) {
    const declaration = local(info, node, node.text);
    // import("…").then(({ f }) => f())：解构的回调参数按静态 import 处理。
    if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && ts.isParameter(declaration.parent.parent)) {
      const target = thenModule(info, declaration.parent.parent), name = declaration.propertyName ?? declaration.name;
      if (target && ts.isIdentifier(name)) return { target, name: name.text, alias: name.text !== node.text };
    }
    // const { f } = await import("…")：按静态 import 处理，改名的仍算别名。
    if (declaration && ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent) && ts.isVariableDeclaration(declaration.parent.parent)) {
      const target = importTarget(info, declaration.parent.parent.initializer), name = declaration.propertyName ?? declaration.name;
      if (target && ts.isIdentifier(name)) return { target, name: name.text, alias: name.text !== node.text };
    }
    return declaration ? { name: node.text, alias: false, node: declaration } : info.imports.get(node.text);
  }
  if (ts.isPropertyAccessExpression(node)) {
    // (await import("…")).f 和 const m = await import("…"); m.f
    const direct = importTarget(info, node.expression);
    if (direct) return { target: direct, name: node.name.text, alias: false };
    if (!ts.isIdentifier(node.expression)) return;
    const declaration = local(info, node, node.expression.text);
    if (declaration) {
      // const m = await import("…"); m.f 和 import("…").then(m => m.f())
      const target = ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) ? importTarget(info, declaration.initializer) : thenModule(info, declaration);
      return target ? { target, name: node.name.text, alias: false } : undefined;
    }
    const imported = info.imports.get(node.expression.text);
    if (imported?.name === "*" || imported?.name === "default") return { ...imported, name: node.name.text };
  }
}
