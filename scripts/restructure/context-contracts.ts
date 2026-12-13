// V0：全开状态的静态知识读写清单。只加载声明，不执行领域实现或打开数据库。
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import YAML from "yaml";
import { expandTools, CORE_TOOLS, ROLE_TOOLS, TOOL_GROUPS, unknownGroups } from "../../src/agents/tool-help.ts";
import { runModuleSync } from "../../src/kernel/modules/sync.ts";
import { moduleList } from "../../src/app/module-list.ts";
import { roleFile, roleNames } from "../../src/kernel/agent/role-catalog.ts";
import { clearContextRegistryForTests, registerContext, contextKindsForTool, validateContextRegistry } from "../../src/kernel/modules/context-registry.ts";
import type { ConsumerDeclaration } from "../../src/kernel/modules/context-types.ts";

export type Direction = "read" | "write";
// 只取 V0 使用的字段，注入声明由其他交办迁移。
export interface Kind {
  id: string;
  storage: { tables?: readonly string[]; files?: readonly string[] };
  read: { tools?: readonly string[] };
  write: { tools: readonly string[] };
}
export interface Consumer {
  directory: string;
  declaration: ConsumerDeclaration;
  /** 声明旁已有的文件定位，只用于同目录内消歧。 */
  files?: string[];
}
export interface RoleTools { name: string; file: string; tools: string[]; line?: number }
export interface Input {
  kinds: Kind[];
  consumers: Consumer[];
  roles: RoleTools[];
  sources: { file: string; text: string }[];
}
export interface Evidence {
  file: string;
  line: number;
  detail: string;
}
export interface Access extends Evidence { direction: Direction; kinds: string[]; consumer?: string }
export interface Gap extends Evidence {
  category: "declaration" | "implementation";
  consumer: string;
  direction: Direction;
  kind: string;
  tool?: string;
}
export interface ConsumerReport {
  id: string;
  directory: string;
  roles: string[];
  runs: string[];
  tools: string[];
  uncertainTools: string[];
  declared: { read: string[]; write: string[] };
  inferred: { read: string[]; write: string[] };
  missing: { read: string[]; write: string[] };
  extra: { read: string[]; write: string[] };
}
export interface Inventory {
  tools: { name: string; read: string[]; write: string[]; core: boolean; role: boolean; knowledge: boolean; observed: { read: string[]; write: string[] } }[];
  unmapped: string[];
  consumers: ConsumerReport[];
  accesses: Access[];
  gaps: Gap[];
  ambiguities: Evidence[];
}
/** `ambiguities` is only a count: the list itself is in `--report`, and it is not compared. */
export interface Baseline { version: 1; gaps: Record<string, number>; ambiguities: number }
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
/** Code-unit order: `localeCompare` follows the machine's locale, and the baseline is compared byte for byte. */
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const normalized = (file: string) => file.replace(/\\/g, "/");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const baselineFile = "scripts/context-contracts-baseline.json";
const dbNames = new Set(["all", "one", "run", "stmt", "iterate", "exec"]);
const fsRead = new Set(["readFile", "readFileSync", "readdir", "readdirSync", "opendir", "opendirSync", "stat", "statSync", "lstat", "lstatSync", "access", "accessSync", "existsSync", "createReadStream"]);
const fsWrite = new Set(["writeFile", "writeFileSync", "appendFile", "appendFileSync", "mkdir", "mkdirSync", "rm", "rmSync", "rmdir", "rmdirSync", "unlink", "unlinkSync", "rename", "renameSync", "copyFile", "copyFileSync", "createWriteStream"]);
const unquote = (name: string) => name.replace(/["`\[\]]/g, "").split(".").at(-1)!;

/** 字符串/注释里的 SQL 关键词不参与表定位；保留引用标识符。 */
export function sqlAccesses(sql: string): { direction: Direction; table: string }[] {
  const clean = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ").replace(/'(?:''|[^'])*'/g, "''");
  const identifier = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[a-zA-Z_][\\w$]*)(?:\\.(?:"[^"]+"|[a-zA-Z_][\\w$]*))?';
  const result: { direction: Direction; table: string }[] = [];
  const ctes = new Set([...clean.matchAll(/(?:\bwith\s+(?:recursive\s+)?|,)\s*([\w]+)\s*(?:\([^)]*\)\s*)?as\s*\(/gi)].map(m => m[1].toLowerCase()));
  const writes = new RegExp(`\\b(insert\\s+(?:or\\s+\\w+\\s+)?into|replace\\s+into|update(?:\\s+or\\s+\\w+)?|delete\\s+from)\\s+(${identifier})`, "gi");
  for (const match of clean.matchAll(writes)) result.push({ direction: "write", table: unquote(match[2]).toLowerCase() });
  const reads = new RegExp(`\\b(from|join)\\s+(${identifier})`, "gi");
  for (const match of clean.matchAll(reads)) {
    if (/\bdelete\s*$/i.test(clean.slice(0, match.index))) continue;
    const table = unquote(match[2]).toLowerCase();
    if (!ctes.has(table)) result.push({ direction: "read", table });
  }
  // FROM 中逗号分隔的多个表，不能把第二个表漏成已覆盖。
  const commaTables = new RegExp(`\\bfrom\\s+${identifier}(?:\\s+(?:as\\s+)?[a-zA-Z_][\\w$]*)?((?:\\s*,\\s*${identifier}(?:\\s+(?:as\\s+)?[a-zA-Z_][\\w$]*)?)+)`, "gi");
  for (const clause of clean.matchAll(commaTables)) for (const match of clause[1].matchAll(new RegExp(`,\\s*(${identifier})`, "g"))) {
    const table = unquote(match[1]).toLowerCase();
    if (!ctes.has(table)) result.push({ direction: "read", table });
  }
  return result;
}

function patternRegex(pattern: string): RegExp {
  // <空间>/<space>/<user> 是存储声明的槽；* 是单段，** 可以跨目录。
  const parts = pattern.split(/(<[^>]+>|\*\*\/|\*\*|\*)/);
  return new RegExp("^" + parts.map(part => part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" || /^</.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("") + "$", "i");
}
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  return node;
}
function property(node: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const item = node.properties.find(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === name);
  return item && ts.isPropertyAssignment(item) ? item.initializer : undefined;
}
function location(node: ts.Node, file: string, detail: string): Evidence {
  return { file, line: node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1, detail };
}
function ownerFunction(node: ts.Node): ts.Node {
  let at = node.parent;
  while (!ts.isSourceFile(at) && !ts.isFunctionLike(at)) at = at.parent;
  return at;
}
interface Binding { target?: string; name: string; alias: boolean; node?: ts.Node }
interface FileInfo { file: string; ast: ts.SourceFile; imports: Map<string, Binding>; scopes: Map<ts.Node, Map<string, ts.Node>>; exports: Map<string, ts.Node> }

/** 词法绑定用于防止同名参数被当成数据库入口；不追动态导入和别名。 */
function indexFile(file: string, text: string): FileInfo {
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const info: FileInfo = { file, ast, imports: new Map(), scopes: new Map(), exports: new Map() };
  const bind = (scope: ts.Node, name: ts.BindingName, node: ts.Node) => {
    if (ts.isIdentifier(name)) {
      if (!info.scopes.has(scope)) info.scopes.set(scope, new Map());
      info.scopes.get(scope)!.set(name.text, node);
    } else for (const element of name.elements) if (ts.isBindingElement(element)) bind(scope, element.name, node);
  };
  ts.forEachChild(ast, function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      const raw = node.moduleSpecifier.text;
      const target = raw.startsWith(".") ? posix.normalize(posix.join(posix.dirname(file), raw)) : raw;
      const clause = node.importClause;
      if (clause?.name) info.imports.set(clause.name.text, { target, name: "default", alias: false });
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) for (const item of clause.namedBindings.elements) {
        if (!item.isTypeOnly) info.imports.set(item.name.text, { target, name: (item.propertyName ?? item.name).text, alias: !!item.propertyName && item.propertyName.text !== item.name.text });
      }
      else if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) info.imports.set(clause.namedBindings.name.text, { target, name: "*", alias: false });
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
function local(info: FileInfo, node: ts.Node, name: string): ts.Node | undefined {
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    const found = info.scopes.get(at)?.get(name);
    if (found) return found;
  }
}
function binding(info: FileInfo, node: ts.Expression): Binding | undefined {
  node = unwrap(node);
  if (ts.isIdentifier(node)) {
    const declaration = local(info, node, node.text);
    return declaration ? { name: node.text, alias: false, node: declaration } : info.imports.get(node.text);
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && !local(info, node, node.expression.text)) {
    const imported = info.imports.get(node.expression.text);
    if (imported?.name === "*" || imported?.name === "default") return { ...imported, name: node.name.text };
  }
}
function functionBody(node: ts.Node): ts.Node | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return node.body;
  if (ts.isVariableDeclaration(node) && node.initializer) return functionBody(unwrap(node.initializer));
}
function stringValue(info: FileInfo, node: ts.Expression, seen = new Set<ts.Node>()): { value: string; dynamic: boolean } | undefined {
  node = unwrap(node);
  if (seen.has(node)) return;
  seen.add(node);
  if (ts.isStringLiteralLike(node)) return { value: node.text, dynamic: false };
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text, dynamic = false;
    for (const span of node.templateSpans) {
      const part = stringValue(info, span.expression, new Set(seen));
      value += (part?.value ?? "<dynamic>") + span.literal.text;
      dynamic ||= !part || part.dynamic;
    }
    return { value, dynamic };
  }
  if (ts.isIdentifier(node)) {
    const declaration = local(info, node, node.text);
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isIdentifier(declaration.name)
      && ts.isVariableDeclarationList(declaration.parent) && declaration.parent.flags & ts.NodeFlags.Const) return stringValue(info, declaration.initializer, seen);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const a = stringValue(info, node.left, new Set(seen)), b = stringValue(info, node.right, new Set(seen));
    return { value: (a?.value ?? "<dynamic>") + (b?.value ?? "<dynamic>"), dynamic: !a || !b || a.dynamic || b.dynamic };
  }
  if (ts.isPropertyAccessExpression(node) && node.name.text === "libraryDir") return { value: "library", dynamic: false };
  if (ts.isCallExpression(node)) {
    const call = binding(info, node.expression);
    if (call?.target === "node:path" && ["join", "resolve"].includes(call.name)) {
      const parts = node.arguments.map(arg => stringValue(info, arg, new Set(seen)));
      return { value: parts.map(p => p?.value ?? "<dynamic>").join("/"), dynamic: parts.some(p => !p || p.dynamic) };
    }
  }
}

export function collectContracts(input: Input): Inventory {
  const restore = clearContextRegistryForTests();
  try {
    // 登记表只消费 storage/read.tools/write.tools；沿用现有聚合，不复制映射逻辑。
    for (const kind of input.kinds) registerContext("scan", [{ ...kind, label: kind.id, switchable: false, scopes: [],
      read: { ...kind.read, search: false, injections: [] }, origin: { refs: [], reader: "scan" }, version: [], maintenance: [], promotion: [] }]);
    validateContextRegistry();
    return analyze(input);
  } finally { restore(); }
}
function analyze(input: Input): Inventory {
  const infos = new Map(input.sources.map(source => [normalized(source.file), indexFile(normalized(source.file), source.text)]));
  const tables = new Map<string, string[]>();
  const files = input.kinds.flatMap(kind => (kind.storage.files ?? []).map(pattern => ({ kind: kind.id, pattern, regex: patternRegex(pattern) })));
  for (const kind of input.kinds) for (const table of kind.storage.tables ?? []) tables.set(table.toLowerCase(), [...(tables.get(table.toLowerCase()) ?? []), kind.id]);
  const ambiguities: Evidence[] = [], accesses: Access[] = [], gaps: Gap[] = [];
  const ambiguous = (node: ts.Node, info: FileInfo, detail: string) => ambiguities.push(location(node, info.file, detail));
  const effects = new Map<ts.Node, Access[]>(), edges = new Map<ts.Node, Set<ts.Node>>();
  const toolNodes = new Map<string, ts.Node>();
  const nodeInfo = new Map<ts.Node, FileInfo>();
  const direct = (call: ts.CallExpression, info: FileInfo, direction: Direction, kinds: string[], detail: string) => {
    if (!kinds.length) return;
    const access = { ...location(call, info.file, detail), direction, kinds: sorted(kinds) };
    const owner = ownerFunction(call);
    if (!effects.has(owner)) effects.set(owner, []);
    effects.get(owner)!.push(access);
    accesses.push(access);
  };
  const addEdge = (from: ts.Node, to: ts.Node) => {
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from)!.add(to);
  };
  for (const info of infos.values()) {
    nodeInfo.set(info.ast, info);
    ts.forEachChild(info.ast, function visit(node) {
    nodeInfo.set(node, info);
    // 回调中的静态读写归入它所在的函数，工具 handler 自身仍有独立入口。
    if (ts.isFunctionLike(node)) addEdge(ownerFunction(node), node);
    if (ts.isCallExpression(node)) {
      const b = binding(info, node.expression);
      const db = b?.target === "src/core/db.ts" && dbNames.has(b.name);
      const fs = b?.target && ["node:fs", "node:fs/promises", "fs", "fs/promises"].includes(b.target) && (fsRead.has(b.name) || fsWrite.has(b.name));
      if (b?.alias && (db || fs || b.target === "node:fs" || b.target === "node:fs/promises" || b.target?.startsWith("src/context/"))) ambiguous(node, info, `别名调用 ${node.expression.getText(info.ast)}（${b.target}:${b.name}）`);
      else if (db) {
        const arg = node.arguments[1];
        const sql = arg && stringValue(info, arg);
        if (!sql) ambiguous(node, info, `SQL 表名/语句无法静态确定：${node.expression.getText(info.ast)}`);
        else {
          for (const access of sqlAccesses(sql.value)) direct(node, info, access.direction, tables.get(access.table) ?? [], `SQL ${access.direction} ${access.table}`);
          if (/\b(?:from|join|update|into)\s*(?:["`\[])?<dynamic>/i.test(sql.value)) ambiguous(node, info, "动态 SQL 表名");
        }
      } else if (fs) {
        const paths = [node.arguments[0], ...(["rename", "renameSync", "copyFile", "copyFileSync"].includes(b.name) ? [node.arguments[1]] : [])];
        for (const [index, arg] of paths.entries()) {
          const path = arg && stringValue(info, arg);
          if (!path) ambiguous(node, info, `文件路径无法静态确定：${b.name}`);
          else {
            const directoryOperation = /^(?:readdir|opendir|mkdir|rmdir|rm)/.test(b.name);
            const matching = files.filter(f => f.regex.test(path.value) || directoryOperation && f.pattern.split("/").some((_, index, segments) => patternRegex(segments.slice(0, index + 1).join("/")).test(path.value)));
            const direction = fsRead.has(b.name) || b.name.startsWith("copyFile") && index === 0 ? "read" : "write";
            if (path.dynamic) ambiguous(node, info, `动态文件路径：${path.value}`);
            else direct(node, info, direction, matching.map(f => f.kind), `文件 ${direction} ${path.value}`);
          }
        }
      } else if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        const target = arg && ts.isStringLiteralLike(arg) ? posix.join(posix.dirname(info.file), arg.text) : undefined;
        if (!target || /src\/(?:context|loops)\//.test(target) || /core\/db\.ts$/.test(target)) ambiguous(node, info, `动态 import：${arg?.getText(info.ast) ?? "未知目标"}`);
      } else {
        const declaration = b?.node ?? (b?.target && infos.get(b.target)?.exports.get(b.name));
        const body = declaration && functionBody(declaration);
        if (body && !b?.alias) addEdge(ownerFunction(node), body.parent);
        else if (b?.target?.startsWith("src/context/") || ts.isElementAccessExpression(node.expression)) ambiguous(node, info, `未知调用：${node.expression.getText(info.ast)}`);
        // const query = one 等局部别名，以及动态导入的解构绑定。
        else if (b?.node && ts.isVariableDeclaration(b.node) && b.node.initializer) {
          const original = binding(info, b.node.initializer);
          if (original?.target === "src/core/db.ts" || original?.target?.startsWith("src/context/") || /\bimport\s*\(/.test(b.node.initializer.getText(info.ast))) ambiguous(node, info, `别名/动态绑定调用：${node.expression.getText(info.ast)}`);
        }
      }
      if (node.arguments[0] && ts.isObjectLiteralExpression(node.arguments[0])) {
        const object = node.arguments[0], name = property(object, "name"), handler = property(object, "handler");
        if (name && ts.isStringLiteralLike(name) && handler && (ts.isArrowFunction(handler) || ts.isFunctionExpression(handler))) toolNodes.set(name.text, handler);
      }
    }
    ts.forEachChild(node, visit);
    });
  }
  const reachable = (start: ts.Node): Access[] => {
    const seen = new Set<ts.Node>(), result: Access[] = [], queue = [start];
    while (queue.length) {
      const node = queue.pop()!;
      if (seen.has(node)) continue;
      seen.add(node);
      result.push(...(effects.get(node) ?? []));
      queue.push(...(edges.get(node) ?? []));
    }
    return result;
  };
  const knowledge = new Set(input.kinds.flatMap(k => [...(k.read.tools ?? []), ...k.write.tools]));
  const toolAccesses = new Map([...toolNodes].map(([name, node]) => [name, reachable(node)]));
  for (const [name, accesses] of toolAccesses) if (accesses.length) knowledge.add(name);
  const roleMap = new Map(input.roles.map(role => [role.name, role]));
  // 运行入口补给角色的交结果工具。只采用能定位消费者的静态配置；动态裁剪留歧义。
  const runTools = new Map<string, { add: Set<string>; deny: Set<string>; dynamic: boolean; uncertainDeny: boolean; evidence: Evidence }[]>();
  for (const info of infos.values()) ts.forEachChild(info.ast, function visit(node) {
    if (ts.isCallExpression(node) && binding(info, node.expression)?.name === "runRole") {
      const options = node.arguments.find(ts.isObjectLiteralExpression);
      if (options) {
        const roleNode = property(options, "role");
        const role = roleNode && stringValue(info, roleNode);
        let candidates = input.consumers.filter(c => info.file.startsWith(c.directory + "/") && role && c.declaration.roles.includes(role.value));
        const located = candidates.filter(c => c.files?.includes(info.file.slice(c.directory.length + 1)));
        if (located.length === 1) candidates = located;
        const stage = property(options, "stageKey");
        const stageValue = stage && stringValue(info, stage)?.value.split("/")[0];
        const staged = candidates.filter(c => stageValue && c.declaration.runs.includes(stageValue));
        if (staged.length === 1) candidates = staged;
        const add = new Set<string>(), deny = new Set<string>();
        let dynamic = !role || role.dynamic || options.properties.some(ts.isSpreadAssignment);
        let uncertainDeny = options.properties.some(ts.isSpreadAssignment);
        for (const field of ["addTools", "denyTools"] as const) {
          const value = property(options, field);
          if (!value) continue;
          if (ts.isArrayLiteralExpression(value) && value.elements.every(ts.isStringLiteralLike)) {
            for (const name of value.elements) (field === "addTools" ? add : deny).add((name as ts.StringLiteral).text);
          } else {
            dynamic = true;
            if (field === "denyTools") uncertainDeny = true;
            // 条件性新增也属于可能授出的能力；条件性拒绝不能当成一律拒绝。
            if (field === "addTools") ts.forEachChild(value, function literals(child) {
              if (ts.isStringLiteralLike(child)) add.add(child.text);
              ts.forEachChild(child, literals);
            });
          }
        }
        const evidence = location(node, info.file, `运行工具配置：${role?.value ?? "动态角色"}`);
        if (candidates.length === 1) {
          const id = candidates[0].declaration.id;
          if (!runTools.has(id)) runTools.set(id, []);
          runTools.get(id)!.push({ add, deny, dynamic, uncertainDeny, evidence });
          if (dynamic) ambiguities.push({ ...evidence, detail: `${id} 动态运行工具配置（动态拒绝/展开部分不作为已覆盖）` });
        } else if (property(options, "addTools") || property(options, "denyTools") || dynamic) ambiguities.push({ ...evidence, detail: `${evidence.detail}；消费者归属无法确定` });
      }
    }
    ts.forEachChild(node, visit);
  });
  const reports: ConsumerReport[] = input.consumers.map(({ declaration: c, directory }) => {
    const tools = new Set<string>();
    for (const name of c.roles) {
      const role = roleMap.get(name);
      if (!role) { ambiguities.push({ file: directory, line: 1, detail: `角色工具清单缺失：${name}` }); continue; }
      for (const group of unknownGroups(role.tools)) ambiguities.push({ file: role.file, line: role.line ?? 1, detail: `未知工具分组：${group}` });
      for (const tool of expandTools(role.tools)) tools.add(tool);
    }
    const overrides = runTools.get(c.id) ?? [];
    const uncertainTools = overrides.some(o => o.uncertainDeny) ? sorted(tools).filter(tool => !overrides.some(o => o.add.has(tool))) : [];
    for (const override of overrides) for (const tool of override.add) tools.add(tool);
    if (overrides.length && overrides.every(o => !o.dynamic)) {
      for (const tool of overrides[0].deny) if (overrides.every(o => o.deny.has(tool))) tools.delete(tool);
    }
    return { id: c.id, directory, roles: [...c.roles], runs: [...c.runs], tools: sorted(tools), uncertainTools,
      declared: { read: sorted(c.reads.map(a => a.kind)), write: sorted(c.writes.map(a => a.kind)) },
      inferred: { read: [], write: [] }, missing: { read: [], write: [] }, extra: { read: [], write: [] } };
  });
  const byId = new Map(reports.map(report => [report.id, report]));
  for (const report of reports) for (const tool of report.tools) for (const direction of ["read", "write"] as const) {
    const kinds = contextKindsForTool(tool, direction);
    if (report.uncertainTools.includes(tool)) continue;
    report.inferred[direction].push(...kinds);
    for (const kind of kinds) if (!report.declared[direction].includes(kind)) {
      const role = input.roles.find(r => report.roles.includes(r.name) && expandTools(r.tools).includes(tool));
      const origin = runTools.get(report.id)?.find(o => o.add.has(tool))?.evidence;
      gaps.push({ category: "declaration", consumer: report.id, direction, kind, tool, file: role?.file ?? origin!.file, line: origin && !role ? origin.line : role?.line ?? 1, detail: `工具 ${tool} 映射 ${kind}` });
    }
  }
  const assign = (access: Access, node?: ts.Node): string | undefined => {
    let candidates = input.consumers.filter(c => access.file.startsWith(c.directory + "/"));
    const depth = Math.max(...candidates.map(c => c.directory.length));
    candidates = candidates.filter(c => c.directory.length === depth);
    if (candidates.length === 1) return candidates[0].declaration.id;
    const relative = candidates.length ? access.file.slice(candidates[0].directory.length + 1) : "";
    const located = candidates.filter(c => c.files?.some(file => relative === file));
    if (located.length === 1) return located[0].declaration.id;
    if (node) {
      const body = functionBody(ts.isFunctionLike(node) ? node : ownerFunction(node));
      const text = body?.getText() ?? "";
      const literals = sorted([...text.matchAll(/\b(?:role|kind)\s*:\s*["']([^"']+)["']/g)].map(m => m[1]));
      const matches = candidates.filter(c => literals.some(value => c.declaration.roles.includes(value) || c.declaration.runs.includes(value)));
      if (matches.length === 1) return matches[0].declaration.id;
    }
    ambiguous(node ?? infos.get(access.file)!.ast, infos.get(access.file)!, `消费者归属无法确定：${access.detail}；候选 ${candidates.map(c => c.declaration.id).join(", ") || "无目录声明"}`);
    // 使用访问行号，避免把无法归属的访问全部压到文件第一行。
    ambiguities.at(-1)!.line = access.line;
  };
  for (const [owner, ownAccesses] of effects) {
    const info = nodeInfo.get(owner);
    if (!info || !/^src\/(?:loops|context)\//.test(info.file)) continue;
    for (const access of ownAccesses) {
      access.consumer = assign(access, owner);
      if (!access.consumer) continue;
      const report = byId.get(access.consumer)!;
      report.inferred[access.direction].push(...access.kinds);
      for (const kind of access.kinds) if (!report.declared[access.direction].includes(kind)) gaps.push({ ...access, category: "implementation", consumer: access.consumer, kind });
    }
  }
  // 静态函数封装也给出调用点证据；动态和别名已进入歧义，不作为已覆盖。
  for (const info of infos.values()) if (/^src\/(?:loops|context)\//.test(info.file)) ts.forEachChild(info.ast, function visit(node) {
    if (ts.isCallExpression(node)) {
      const b = binding(info, node.expression);
      const declaration = b?.target?.startsWith("src/context/") && !b.alias ? infos.get(b.target)?.exports.get(b.name) : undefined;
      const body = declaration && functionBody(declaration);
      if (body) for (const direction of ["read", "write"] as const) {
        const kinds = sorted(reachable(body.parent).filter(a => a.direction === direction).flatMap(a => a.kinds));
        if (kinds.length) {
          const access: Access = { ...location(node, info.file, `封装 ${direction} ${b!.target}:${b!.name}`), direction, kinds };
          access.consumer = assign(access, node);
          accesses.push(access);
          if (access.consumer) {
            const report = byId.get(access.consumer)!;
            report.inferred[direction].push(...kinds);
            for (const kind of kinds) if (!report.declared[direction].includes(kind)) gaps.push({ ...access, category: "implementation", consumer: access.consumer, kind });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  });
  for (const report of reports) for (const direction of ["read", "write"] as const) {
    report.inferred[direction] = sorted(report.inferred[direction]);
    report.missing[direction] = report.inferred[direction].filter(k => !report.declared[direction].includes(k));
    report.extra[direction] = report.declared[direction].filter(k => !report.inferred[direction].includes(k));
  }
  const names = sorted([...reports.flatMap(r => r.tools), ...knowledge, ...CORE_TOOLS, ...ROLE_TOOLS, ...TOOL_GROUPS.flatMap(g => g.tools)]);
  const tools = names.map(name => ({ name, read: sorted(contextKindsForTool(name, "read")), write: sorted(contextKindsForTool(name, "write")), core: CORE_TOOLS.has(name), role: ROLE_TOOLS.includes(name), knowledge: knowledge.has(name), observed: { read: sorted((toolAccesses.get(name) ?? []).filter(a => a.direction === "read").flatMap(a => a.kinds)), write: sorted((toolAccesses.get(name) ?? []).filter(a => a.direction === "write").flatMap(a => a.kinds)) } }));
  const unmapped = tools.filter(t => t.knowledge && !t.read.length && !t.write.length).map(t => t.name);
  for (const tool of unmapped) {
    const node = toolNodes.get(tool)!;
    const info = nodeInfo.get(node)!;
    gaps.push({ ...location(node, info.file, `知识工具 ${tool} 未映射到种类`), category: "declaration", consumer: "<tool-mapping>", direction: toolAccesses.get(tool)!.some(a => a.direction === "read") ? "read" : "write", kind: "<unmapped>", tool });
  }
  const uniqueEvidence = <T extends Evidence>(list: T[]) => [...new Map(list.map(item => [JSON.stringify(item), item])).values()].sort((a, b) => byCode(a.file, b.file) || a.line - b.line || byCode(a.detail, b.detail));
  return { tools, unmapped, consumers: reports, accesses, gaps: uniqueEvidence(gaps), ambiguities: uniqueEvidence(ambiguities.filter(a => /^src\/(?:loops|context)\//.test(a.file) || a.detail.startsWith("角色") || a.detail.startsWith("未知工具"))) };
}

/** 按消费者、方向、种类、文件和读写的对象计数，不带行号和行内容：改写或挪动已有的一行不算新缺口，同一文件里多出一处同样的读写才算。 */
export function gapKey(gap: Gap, sources: Input["sources"]): string {
  void sources;
  return [gap.category, gap.consumer, gap.direction, gap.kind, gap.file, gap.tool ?? "-", gap.detail].join(" | ");
}
export function createBaseline(inventory: Inventory, sources: Input["sources"]): Baseline {
  const counts: Record<string, number> = {};
  for (const gap of inventory.gaps) { const key = gapKey(gap, sources); counts[key] = (counts[key] ?? 0) + 1; }
  return { version: 1, gaps: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => byCode(a, b))), ambiguities: inventory.ambiguities.length };
}
export function compareBaseline(current: Baseline, baseline: Baseline): { errors: string[]; decreases: string[] } {
  const errors = Object.entries(current.gaps).filter(([key, count]) => count > (baseline.gaps[key] ?? 0)).map(([key, count]) => `${key}：${baseline.gaps[key] ?? 0} → ${count}`);
  const decreases = Object.entries(baseline.gaps).filter(([key, count]) => (current.gaps[key] ?? 0) < count).map(([key, count]) => `${key}：${count} → ${current.gaps[key] ?? 0}`);
  return { errors, decreases };
}

export async function repositoryInput(directory = root): Promise<Input> {
  runModuleSync(moduleList, moduleList);
  const paths = execFileSync("git", ["ls-files", "--", "src"], { cwd: directory, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).split(/\r?\n/).filter(file => file.endsWith(".ts"));
  const sources = paths.map(file => ({ file, text: readFileSync(join(directory, file), "utf8") }));
  const kinds: Kind[] = [], consumers: Consumer[] = [];
  for (const { file, text } of sources) {
    if (!/(?:^|\/)(?:context|consumers|declarations)\.ts$/.test(file)) continue;
    // 只导入已知为常量声明的文件，绝不导入 tools/context 等运行实现。
    if (!/export const (?:contextDeclarations|consumers)\s*:/.test(text)) continue;
    const exports = await import(pathToFileURL(join(directory, file)).href) as { contextDeclarations?: Kind[]; consumers?: ConsumerDeclaration[] };
    kinds.push(...(exports.contextDeclarations ?? []));
    const directoryName = file.split("/").slice(0, 3).join("/");
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const hints = new Map<string, string[]>();
    ts.forEachChild(ast, function visit(node) {
      if (ts.isObjectLiteralExpression(node)) {
        const id = property(node, "id");
        if (id && ts.isStringLiteralLike(id)) {
          const comments = text.slice(node.getFullStart(), node.getStart());
          hints.set(id.text, sorted([...comments.matchAll(/\b([\w-]+(?:\/[\w-]+)*\.ts)\b/g)].map(m => m[1])));
        }
      }
      ts.forEachChild(node, visit);
    });
    for (const declaration of exports.consumers ?? []) consumers.push({ declaration, directory: directoryName, files: hints.get(declaration.id) });
  }
  const roles = roleNames.map(name => {
    const absolute = fileURLToPath(roleFile(name));
    const raw = readFileSync(absolute, "utf8").replace(/\r\n/g, "\n");
    const match = /^---\n([\s\S]*?)\n---\n/.exec(raw);
    const meta = (match ? YAML.parse(match[1]) : {}) as { tools?: string[] };
    // 与 prepareRun 一样补非访客技能和审批等待；CORE_TOOLS 只影响直接展示，不向角色授出全部工具。
    const tools = [...(meta.tools ?? [])];
    if (!["guest", "gatekeeper"].includes(name)) tools.push("list_skills", "read_skill", "wait_answer");
    if (name === "assistant") tools.push("ask_user", "suggest_next", "withdraw_ask", "write_file");
    return { name, file: normalized(absolute).slice(normalized(directory).length + 1), tools, line: raw.split("\n").findIndex(line => /^tools:/.test(line)) + 1 };
  });
  return { kinds, consumers, roles, sources };
}
export function summary(inventory: Inventory) {
  const knowledge = inventory.tools.filter(t => t.knowledge);
  return { tools: inventory.tools.length, knowledgeTools: knowledge.length, mapped: knowledge.length - inventory.unmapped.length,
    unmapped: inventory.unmapped.length, consumers: inventory.consumers.length,
    differingConsumers: inventory.consumers.filter(c => c.missing.read.length || c.missing.write.length).length,
    ambiguities: inventory.ambiguities.length, declarationGaps: inventory.gaps.filter(g => g.category === "declaration").length,
    implementationGaps: inventory.gaps.filter(g => g.category === "implementation").length };
}
export function renderReport(inventory: Inventory): string {
  const evidence = (items: Evidence[]) => items.map(e => `- ${e.file}:${e.line} — ${e.detail}`).join("\n") || "无";
  return ["# context 静态读写报告", JSON.stringify(summary(inventory)),
    "工具数包含全开分组、CORE_TOOLS、ROLE_TOOLS 和角色显式工具。已映射/未映射以静态确认的知识工具为分母。无工具角色不虚构工具；多声明仅列出。歧义不算失败或通过。",
    "## 消费者", ...inventory.consumers.map(c => [
      `### ${c.id}（${c.directory}）`, `角色：${c.roles.join(", ") || "无"}；运行：${c.runs.join(", ") || "无"}`,
      `工具（角色与运行展开）：${c.tools.join(", ") || "无"}`,
      `动态裁剪待核对：${c.uncertainTools.join(", ") || "无"}`,
      ...(["read", "write"] as const).map(d => `${d} 声明：${c.declared[d].join(", ") || "无"}\n\n${d} 推出：${c.inferred[d].join(", ") || "无"}\n\n${d} 缺少：${c.missing[d].join(", ") || "无"}；多声明：${c.extra[d].join(", ") || "无"}`),
    ].join("\n\n")),
    "## 工具映射", ...inventory.tools.map(t => `- ${t.name}：read=[${t.read.join(", ")}], write=[${t.write.join(", ")}], CORE=${t.core}, ROLE=${t.role}, 知识=${t.knowledge}；静态 read=[${t.observed.read.join(", ")}], write=[${t.observed.write.join(", ")}]`),
    "## 未映射的知识工具", inventory.unmapped.join(", ") || "无",
    "## 声明漏了（工具能力超过声明，含工具映射缺失）", evidence(inventory.gaps.filter(g => g.category === "declaration").map(g => ({ ...g, detail: `${g.consumer} ${g.direction} ${g.kind}：${g.detail}` }))),
    "## 实现多读写了（静态访问超过声明，待人工决定改哪一方）", evidence(inventory.gaps.filter(g => g.category === "implementation").map(g => ({ ...g, detail: `${g.consumer} ${g.direction} ${g.kind}：${g.detail}` }))),
    "## 判断不了", evidence(inventory.ambiguities),
  ].join("\n\n") + "\n";
}
async function main(args: string[]) {
  const baselineArgs = args.filter(arg => arg.startsWith("--baseline="));
  args = args.filter(arg => !arg.startsWith("--baseline="));
  if (args.some(arg => !["--report", "--update-baseline", "--json"].includes(arg)) || args.length > 1 || baselineArgs.length > 1 || baselineArgs[0] === "--baseline=")
    throw new Error("用法：node scripts/restructure/context-contracts.ts [--report | --json | --update-baseline] [--baseline=<文件>]");
  const input = await repositoryInput(), inventory = collectContracts(input);
  const current = createBaseline(inventory, input.sources), file = baselineArgs.length ? resolve(baselineArgs[0].slice("--baseline=".length)) : join(root, baselineFile);
  if (args[0] === "--report") { console.log(renderReport(inventory)); return; }
  if (args[0] === "--json") { console.log(JSON.stringify(inventory, null, 2)); return; }
  const comparison = existsSync(file) ? compareBaseline(current, JSON.parse(readFileSync(file, "utf8")) as Baseline) : { errors: [], decreases: [] };
  if (args[0] === "--update-baseline") {
    // Like the other structure baselines: growth is accepted here and explained in the commit message.
    for (const error of comparison.errors) console.log(`新增：${error}`);
    writeFileSync(file, JSON.stringify(current, null, 2) + "\n");
    console.log(`已更新 ${baselineArgs[0] ?? baselineFile}`);
  } else {
    if (!existsSync(file)) comparison.errors.push(`缺少 ${baselineFile}，先 --update-baseline 初始化`);
    for (const error of comparison.errors) console.error(error);
    if (comparison.errors.length) process.exitCode = 1;
    console.log(`context 守卫：${comparison.errors.length} 条新增缺口，${comparison.decreases.length} 条可下调基线`);
  }
  console.log(JSON.stringify(summary(inventory)));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main(process.argv.slice(2));
