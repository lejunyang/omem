import ts from "typescript";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The entry everybody goes through, the synchronous one under it, and where its statements run (kernel/db/threads-worker.ts). */
const SQL_ENTRIES: ReadonlySet<string> = new Set(["src/core/db.ts", "src/kernel/db/sync.ts", "src/kernel/db/threads-worker.ts"]);

/** Only these modules operate on SQLite files; ordinary application stores are excluded. */
export const SQLITE_FILE_MODULES: ReadonlyArray<{ file: string; reason: string }> = [
  { file: "src/kernel/peers/pull.ts", reason: "分批合并设备数据或覆盖本机数据库" },
  { file: "src/kernel/peers/pull-data.ts", reason: "准备设备 SQLite 副本，按目录与行号换算标识" },
  { file: "src/kernel/peers/pull-snapshot.ts", reason: "按读事务导出记录，用加密工作库接收和预览" },
  { file: "src/kernel/peers/pull-repos.ts", reason: "恢复随快照传输的 Git 仓库并登记文件副本" },
  { file: "src/kernel/peers/assets/store.ts", reason: "拉取期间的文件清单和分块，只写在加密临时库里" },
  { file: "src/kernel/peers/assets/install.ts", reason: "拉取覆盖本机时，比对附加库与本机库的运行状态" },
  { file: "src/kernel/peers/secure/mappings.ts", reason: "拉取期间的标识对照表，只写在加密临时库里" },
  { file: "src/kernel/db/storage-scan.ts", reason: "只读扫描 SQLite 文件页、dbstat 与附件占用" },
  { file: "src/kernel/db/file-refs-worker.ts", reason: "直接打开本机库文件执行引用索引回填" },
  { file: "src/context/search/read-worker.ts", reason: "独立进程打开本机只读文件，执行检索任务" },
  { file: "src/kernel/identity/vault.ts", reason: "独立密钥库文件，有自己的表结构与连接生命周期" },
  { file: "src/kernel/db/encrypted-scratch.ts", reason: "设备拉取用的加密临时库，用完就删，只由 SQLite3MC 驱动打开" },
  { file: "src/kernel/db/sqlite-file.ts", reason: "按文件只读查询、空闲页统计与 vacuum 压缩" },
  { file: "src/loops/improve/worlds/scope.ts", reason: "只读打开冻结的来源库，按它实际有的表和列圈出范围" },
  { file: "src/loops/improve/worlds/freeze.ts", reason: "只读打开冻结的来源库，在一个读事务里逐表导出" },
  { file: "src/loops/improve/worlds/build.ts", reason: "把冻结的行灌进刚建的 SQLite 数据目录" },
];
export type DirectKind = "prepare" | "exec" | "connection" | "isTransaction" | "driver";
/** An exception must name a function or an inline marker and explain the preserved behavior. */
export const DIRECT_SQL_EXCEPTIONS: ReadonlyArray<{ file: string; kind: DirectKind; function?: string; marker?: string; reason: string }> = [];
const DRIVER_METHODS = ["function", "aggregate", "loadExtension", "enableLoadExtension", "setReadBigInts", "setAllowBareNamedParameters", "setAllowUnknownNamedParameters", "setReturnArrays", "createSession", "applyChangeset", "createTagStore", "setAuthorizer"];
export interface DirectAccess extends Location {
  kind: DirectKind;
  scope: "sqlite-file" | "exception" | "other";
  replacement: string;
}

export const SQLITE_PATTERNS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  ...["json", "json_extract", "json_each", "json_tree", "json_group_array", "json_group_object", "json_object", "json_array", "json_set", "json_patch", "json_insert", "json_replace", "json_remove", "json_type", "json_valid", "json_quote", "json_array_length", "json_error_position", "json_pretty", "jsonb", "jsonb_extract", "jsonb_set", "jsonb_patch", "jsonb_array", "jsonb_object", "jsonb_group_array", "jsonb_group_object",
    "strftime", "julianday", "unixepoch", "datetime", "date", "time", "timediff", "group_concat", "bm25", "snippet", "highlight", "ifnull", "iif", "instr", "printf", "typeof", "total"]
    .map(name => ({ name, pattern: new RegExp(`\\b${name}\\s*\\(`) })),
  ...["insert or ignore", "insert or replace", "on conflict", "returning", "rowid", "glob", "pragma", "match", "fts5", "without rowid", "create trigger", "create view", "attach", "vacuum", "indexed by", "collate nocase"]
    .map(name => ({ name, pattern: new RegExp(`\\b${name.replaceAll(" ", "\\s+")}\\b`) })),
  { name: "partial-index", pattern: /\bcreate\s+(?:unique\s+)?index\b[^;]*\bwhere\b/ },
  // SQLite catalogues, driver extensions and remaining documented dialect constructs.
  { name: "other-sqlite", pattern: /\bsqlite_\w+\b|\b(?:dbstat|autoincrement|strict)\b|\binsert\s+or\s+(?:abort|fail|rollback)\b|\b(?:replace\s+into|detach|reindex)\b|\bis\s+(?:\$\{…\}|\?|[:@$]\w+)|\b(?:changes|last_insert_rowid|load_extension|unicode|char|hex|unhex|randomblob|zeroblob|likelihood|likely|unlikely)\s*\(|->>?/ },
];
const SQLITE_FUNCTION_CALL = new RegExp(`(?<![\\w.])(?:${SQLITE_PATTERNS.filter(p => p.pattern.source.endsWith("\\s*\\(")).map(p => p.name).join("|")}|jsonb?_\\w+)\\s*\\(`);

export type SqlKind = "select" | "insert" | "update" | "delete" | "ddl" | "pragma" | "other";
export interface Location { file: string; line: number; function?: string; embedded?: boolean }
export interface SqlEntry extends Location {
  origin: "helper" | "forwarded" | "job" | "prepare" | "exec" | "migration";
  sql: string;
  static: boolean;
  kind: SqlKind;
  sqlite: string[];
  migration?: number;
  /** Static pieces reached through identifiers, branches or builder callbacks. */
  fragments: string[];
  unresolved: boolean;
}
export interface SqlLiteral extends Location {
  column: number;
  sql: string;
  static: boolean;
  kind: SqlKind;
  sqlite: string[];
}
export interface Inventory {
  version: 2;
  filesScanned: number;
  sqlExports: string[];
  functions: { sync: number; async: number };
  statements: SqlEntry[];
  /** SQL-looking literals, counted once at their own source position. */
  literals: SqlLiteral[];
  connections: Location[];
  direct: DirectAccess[];
  entryCalls: Array<Location & { name: string }>;
}
const HOLE = "${…}";
const slash = (path: string) => path.replaceAll("\\", "/");
const literal = (node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);

/** Keep SQL strings/quoted identifiers opaque so keywords in data do not count. */
export function normalizeSql(sql: string): string {
  return sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}
export function sqliteFeatures(sql: string): string[] {
  const normalized = normalizeSql(sql);
  const found = SQLITE_PATTERNS.filter(p => p.pattern.test(normalized)).map(p => p.name);
  const unknownJson = [...normalized.matchAll(/\b(jsonb?_\w+)\s*\(/g)].some(m => !SQLITE_PATTERNS.some(p => p.name === m[1]));
  if (unknownJson && !found.includes("other-sqlite")) found.push("other-sqlite");
  return found;
}
export function kindOf(sql: string): SqlKind {
  const word = normalizeSql(sql).split(" ")[0];
  if (["select", "insert", "update", "delete", "pragma"].includes(word)) return word as SqlKind;
  if (["create", "alter", "drop"].includes(word)) return "ddl";
  if (word === "with") {
    // Find the outer operation after CTE bodies, ignoring nested SELECTs.
    const text = normalizeSql(sql); let depth = 0;
    for (const token of text.match(/\(|\)|\b\w+\b/g) ?? []) {
      if (token === "(") depth++;
      else if (token === ")") depth--;
      else if (!depth && ["select", "insert", "update", "delete"].includes(token)) return token as SqlKind;
    }
  }
  return "other";
}
function looksLikeSql(sql: string): boolean {
  const text = normalizeSql(sql);
  return /^(?:select|insert|update|delete|with|create|alter|drop|pragma|attach|detach|reindex|savepoint|release)\s+[\w?"'`${]/.test(text)
    || /^(?:vacuum|begin|commit|rollback)(?:$|\s+[\w?"'`${])/.test(text)
    || /^(?:where|and|or|from|join|left join|inner join|order by|group by|having|limit|offset|set|values)\s+/.test(text)
    || SQLITE_FUNCTION_CALL.test(text)
    || /\bon\s+conflict\b|\bindexed\s+by\b|\bcollate\s+nocase\b|^returning\s+\w|\b[\w.]+\s+(?:match|glob)\s+[\w?(]|\b[\w.]+\s*->>?|\bis\s+(?:\?|\$\{…\})/.test(text)
    || (/\browid\b/.test(text) && /[,.(=<>]/.test(text));
}
function sourceFiles(root: string): string[] {
  const files: string[] = [];
  function walk(dir: string) {
    if (!existsSync(dir)) return;
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.isDirectory() && !["node_modules", "dist", "test", "tests", "__tests__", "fixtures"].includes(item.name)) walk(join(dir, item.name));
      else if (item.isFile() && item.name.endsWith(".ts") && !/\.(?:test|spec|d)\.ts$/.test(item.name)) files.push(join(dir, item.name));
    }
  }
  for (const dir of ["src", "plugins", "packages"]) walk(join(root, dir));
  return files.sort();
}
function enclosingFunction(node: ts.Node): string | undefined {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) return at.name?.getText();
    if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
      if (ts.isFunctionExpression(at) && at.name) return at.name.text;
      if (ts.isVariableDeclaration(at.parent) || ts.isPropertyAssignment(at.parent)) return at.parent.name.getText();
    }
  }
}

export function collectInventory(root = resolve(dirname(fileURLToPath(import.meta.url)), "..")): Inventory {
  root = resolve(root);
  const files = sourceFiles(root);
  // Use the checker for import aliases/shadowing and to distinguish RegExp.exec from SQLite.exec.
  const program = ts.createProgram(files, { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, types: ["node"], skipLibCheck: true, noEmit: true });
  const checker = program.getTypeChecker();
  const dbFile = join(root, "src/core/db.ts");
  const database = program.getSourceFile(dbFile);
  const sqlExports: string[] = [];
  const entryNames = new Set<string>();
  if (database) for (const declaration of database.statements) {
    if (ts.isFunctionDeclaration(declaration) && declaration.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      entryNames.add(declaration.name!.text);
      // SQL-taking exports; tx/withinTx accept callbacks, openDb accepts a path.
      if (declaration.parameters.some(p => ts.isIdentifier(p.name) && p.name.text === "sql")) sqlExports.push(declaration.name!.text);
    }
  }
  const result: Inventory = { version: 2, filesScanned: files.length, sqlExports, functions: { sync: 0, async: 0 }, statements: [], literals: [], connections: [], direct: [], entryCalls: [] };
  const symbolOf = (node: ts.Node) => {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  const accessOf = (node: ts.Node) => ts.isPropertyAccessExpression(node) ? { receiver: node.expression, name: node.name.text, key: node.name }
    : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? { receiver: node.expression, name: node.argumentExpression.text, key: node.argumentExpression } : undefined;
  function sqliteMember(declaration: ts.Declaration | undefined): boolean {
    const owner = declaration?.parent;
    if (!owner || !ts.isClassDeclaration(owner) || !["DatabaseSync", "StatementSync"].includes(owner.name?.text ?? "")) return false;
    for (let at: ts.Node | undefined = owner.parent; at; at = at.parent) {
      if (ts.isModuleDeclaration(at) && ts.isStringLiteral(at.name) && at.name.text === "node:sqlite") return true;
    }
    return false;
  }
  function bindingKey(node: ts.BindingElement): string | undefined {
    const key = node.propertyName ?? node.name;
    if (ts.isIdentifier(key) || ts.isStringLiteral(key)) return key.text;
    if (ts.isComputedPropertyName(key)) {
      const type = checker.getTypeAtLocation(key.expression);
      if (type.isStringLiteral()) return type.value;
    }
  }
  function databaseMethod(type: ts.Type, at: ts.Node): boolean {
    const signatures = type.getCallSignatures();
    if (signatures.some(s => {
      const owner = s.getDeclaration()?.parent;
      return owner && ts.isInterfaceDeclaration(owner) && owner.name.text === "RegExp";
    })) return false;
    return signatures.some(signature => {
      if (sqliteMember(signature.getDeclaration())) return true;
      const parameter = signature.parameters[0];
      return parameter && checker.isTypeAssignableTo(checker.getStringType(), checker.getTypeOfSymbolAtLocation(parameter, at));
    });
  }
  function databaseCall(call: ts.CallExpression): boolean {
    const callee = call.expression;
    const access = accessOf(callee);
    if (!access || !["prepare", "exec"].includes(access.name) || !call.arguments[0]) return false;
    const receiver = checker.getTypeAtLocation(access.receiver);
    const declarations = symbolOf(access.key)?.declarations ?? [];
    if (receiver.getSymbol()?.name === "RegExp" || declarations.some(d => ts.isInterfaceDeclaration(d.parent) && d.parent.name.text === "RegExp")) return false;
    const argument = call.arguments[0];
    const prefix = literal(argument) ? argument.text : ts.isTemplateExpression(argument) ? argument.head.text : "";
    return databaseMethod(checker.getTypeAtLocation(callee), callee) || /^(?:select|insert|update|delete|with|create|alter|drop|pragma|attach|detach|vacuum|reindex|begin|commit|rollback|savepoint|release)\b/.test(normalizeSql(prefix));
  }
  // Follow SQL parameters through local wrappers and typed worker jobs without executing code.
  const wrappers = new Map<ts.Symbol, number>();
  const wrapperDeclarations = new Map<ts.SignatureDeclaration | ts.JSDocSignature, number>();
  const jobs = new Map<ts.ObjectLiteralExpression, ts.Expression>();
  const calls: ts.CallExpression[] = [];
  const imports: ts.ImportSpecifier[] = [];
  function registerParameter(value: ts.Expression) {
    if (ts.isTemplateExpression(value)) {
      for (const span of value.templateSpans) registerParameter(span.expression);
      return;
    }
    if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      registerParameter(value.left); registerParameter(value.right); return;
    }
    if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isNonNullExpression(value) || ts.isSatisfiesExpression(value)) {
      registerParameter(value.expression); return;
    }
    if (!ts.isIdentifier(value)) return;
    const symbol = ts.isShorthandPropertyAssignment(value.parent) ? checker.getShorthandAssignmentValueSymbol(value.parent) : symbolOf(value);
    const parameter = symbol?.valueDeclaration;
    if (!parameter || !ts.isParameter(parameter)) return;
    const fn = parameter.parent;
    const owner = ts.isFunctionDeclaration(fn) ? fn.name : (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent) ? fn.parent.name : undefined;
    const callable = owner ? symbolOf(owner) : undefined;
    if (callable) {
      wrappers.set(callable, fn.parameters.indexOf(parameter));
      wrapperDeclarations.set(fn, fn.parameters.indexOf(parameter));
    }
  }
  // Returned/destructured functions keep their original call-signature declaration.
  const parameterIndex = (call: ts.CallExpression, symbol: ts.Symbol | undefined) => wrappers.get(symbol!)
    ?? wrapperDeclarations.get(checker.getResolvedSignature(call)?.declaration!);
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    const index = (node: ts.Node) => {
      if (ts.isImportSpecifier(node)) {
        imports.push(node);
        if (database && symbolOf(node.name)?.valueDeclaration?.getSourceFile().fileName === database.fileName) entryNames.add(node.name.text);
      }
      if (ts.isCallExpression(node)) {
        calls.push(node);
        if (databaseCall(node)) registerParameter(node.arguments[0]);
      }
      if (ts.isObjectLiteralExpression(node) && ts.isCallExpression(node.parent) && node.properties.some(p => "name" in p && p.name?.getText(source) === "sql")) {
        const context = checker.getContextualType(node);
        if (context && (context.isUnion() ? context.types : [context]).some(t => t.getProperty("sql"))) for (const prop of node.properties) {
          if ((ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) && prop.name.getText(source) === "sql") {
            const value = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
            jobs.set(node, value);
            registerParameter(value);
          }
        }
      }
      ts.forEachChild(node, index);
    };
    index(source);
  }
  let previous = -1;
  while (previous !== wrappers.size) {
    previous = wrappers.size;
    const names = new Set([...wrappers.keys()].map(s => s.name));
    for (const specifier of imports) if (wrappers.has(symbolOf(specifier.name)!)) names.add(specifier.name.text);
    for (const call of calls) {
      const name = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
      if (!ts.isIdentifier(name) || !names.has(name.text)) continue;
      const index = parameterIndex(call, symbolOf(name));
      if (index !== undefined && call.arguments[index]) registerParameter(call.arguments[index]);
    }
  }
  const wrapperNames = new Set([...wrappers.keys()].map(s => s.name));
  for (const specifier of imports) if (wrappers.has(symbolOf(specifier.name)!)) wrapperNames.add(specifier.name.text);
  function scan(source: ts.SourceFile, file: string, embedded = false, baseLine = 0) {
    const locals = new Map<string, ts.Expression>();
    const handles = new Set<string>();
    const helperNames = new Set([...sqlExports, ...wrapperNames]);
    for (const statement of source.statements) {
      if (ts.isImportDeclaration(statement)) {
        const bindings = statement.importClause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) for (const specifier of bindings.elements) {
          if (sqlExports.includes((specifier.propertyName ?? specifier.name).text)) helperNames.add(specifier.name.text);
        }
      }
    }
    const additions = new Map<ts.Symbol | string, ts.Expression[]>();
    function index(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) locals.set(node.name.text, node.initializer);
      if (ts.isNewExpression(node) && /(?:^|\.)DatabaseSync$/.test(node.expression.getText(source))) {
        if (ts.isVariableDeclaration(node.parent)) handles.add(node.parent.name.getText(source));
        if (ts.isBinaryExpression(node.parent)) handles.add(node.parent.left.getText(source));
      }
      if (ts.isBinaryExpression(node) && ts.isIdentifier(node.left) && node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) {
        const key = embedded ? node.left.text : symbolOf(node.left) ?? node.left.text;
        additions.set(key, [...additions.get(key) ?? [], node.right]);
      }
      ts.forEachChild(node, index);
    }
    index(source);
    function initializer(node: ts.Identifier): ts.Expression | undefined {
      if (embedded) return locals.get(node.text);
      const declaration = symbolOf(node)?.valueDeclaration;
      return declaration && ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
    }
    function skeleton(node: ts.Expression, seen = new Set<ts.Node>()): string {
      if (seen.has(node)) return HOLE;
      const next = new Set(seen).add(node);
      if (literal(node)) return node.text;
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return skeleton(node.expression, next);
      if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(s => HOLE + s.literal.text).join("");
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) return skeleton(node.left, next) + skeleton(node.right, next);
      if (ts.isIdentifier(node)) {
        const value = initializer(node);
        const suffix = additions.get(embedded ? node.text : symbolOf(node) ?? node.text) ?? [];
        return (value ? skeleton(value, next) : HOLE) + suffix.map(n => skeleton(n, next)).join("");
      }
      return HOLE;
    }
    function fragments(node: ts.Node, seen = new Set<ts.Node>()): string[] {
      if (seen.has(node)) return [];
      const next = new Set(seen).add(node);
      if (literal(node)) return [node.text];
      if (ts.isTemplateExpression(node)) return [skeleton(node), ...node.templateSpans.flatMap(s => fragments(s.expression, next))];
      if (ts.isIdentifier(node)) {
        const value = initializer(node);
        const suffix = additions.get(embedded ? node.text : symbolOf(node) ?? node.text) ?? [];
        return [...value ? fragments(value, next) : [], ...suffix.flatMap(n => fragments(n, next))];
      }
      if (ts.isConditionalExpression(node)) return [...fragments(node.whenTrue, next), ...fragments(node.whenFalse, next)];
      if (ts.isBinaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) return [...fragments(node.left, next), ...fragments(node.right, next)];
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) return fragments(node.expression, next);
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ["map", "flatMap", "join"].includes(node.expression.name.text)) {
        const found = fragments(node.expression.expression, next);
        for (const arg of node.arguments) {
          if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
            if (ts.isBlock(arg.body)) {
              const returns = (at: ts.Node) => {
                if (ts.isReturnStatement(at) && at.expression) found.push(...fragments(at.expression, next));
                else if (!ts.isFunctionLike(at)) ts.forEachChild(at, returns);
              };
              returns(arg.body);
            } else found.push(...fragments(arg.body, next));
          }
        }
        return found;
      }
      return [];
    }
    // Core migrations follow the separate baseline.sql. Follow named imports without
    // executing the module. Keep each unresolved spread as a visible entry, as for dynamic SQL.
    function migrationItems(node: ts.Expression, seen = new Set<ts.Node>()): ts.Expression[] | undefined {
      if (seen.has(node)) return;
      const next = new Set(seen).add(node);
      if (ts.isIdentifier(node)) {
        const value = initializer(node);
        return value && migrationItems(value, next);
      }
      if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node))
        return migrationItems(node.expression, next);
      if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(element =>
        ts.isSpreadElement(element) ? migrationItems(element.expression, next) ?? [element] : [element]);
    }
    const location = (node: ts.Node): Location => {
      const origin = node.getSourceFile();
      const line = origin.getLineAndCharacterOfPosition(node.getStart(origin)).line + 1;
      if (origin !== source) return { file: slash(relative(root, origin.fileName)), line, function: enclosingFunction(node) };
      return { file, line: line + baseLine, function: enclosingFunction(node), ...embedded ? { embedded: true } : {} };
    };
    function direct(node: ts.Node, kind: DirectKind, replacement: string) {
      if (SQL_ENTRIES.has(file)) return;
      const at = location(node);
      const line = DIRECT_SQL_EXCEPTIONS.length ? source.text.split("\n")[at.line - 1 - baseLine] : "";
      const exception = DIRECT_SQL_EXCEPTIONS.some(e => e.file === file && e.kind === kind
        && (e.function ? e.function === at.function : !!e.marker && line.includes(e.marker)));
      const scope = exception ? "exception"
        : SQLITE_FILE_MODULES.some(e => e.file === file) ? "sqlite-file" : "other";
      result.direct.push({ ...at, kind, scope, replacement });
    }
    function add(node: ts.Expression, origin: SqlEntry["origin"], site: ts.Node, migration?: number) {
      const pieces = [...new Set(fragments(node))];
      const visible = skeleton(node);
      const sql = visible === HOLE ? pieces.filter(p => kindOf(p) !== "other").sort((a, b) => b.length - a.length)[0] ?? visible : visible;
      const sqlite = [...new Set([sql, ...pieces].flatMap(sqliteFeatures))].sort();
      result.statements.push({ ...location(site), origin, sql, static: literal(node), kind: kindOf(sql === HOLE ? pieces.find(p => kindOf(p) !== "other") ?? sql : sql), sqlite, fragments: pieces, unresolved: sql.includes(HOLE), ...migration !== undefined ? { migration } : {} });
    }
    function visit(node: ts.Node) {
      if (!embedded && ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && !node.dotDotDotToken) {
        const name = bindingKey(node);
        // catch bindings are unknown/any; their driver origin cannot be resolved statically.
        if ((name === "prepare" || name === "exec") && databaseMethod(checker.getTypeAtLocation(node.name), node.name)) {
          direct(node, name, "stmt / exec；不要借出驱动方法");
        } else if (name === "isTransaction" || name === "location" || name && DRIVER_METHODS.includes(name)) {
          const declarations = checker.getPropertyOfType(checker.getTypeAtLocation(node.parent), name)?.declarations ?? [];
          if (declarations.some(sqliteMember) || checker.getTypeAtLocation(node.name).getCallSignatures().some(s => sqliteMember(s.getDeclaration()))) {
            direct(node, name === "isTransaction" ? "isTransaction" : "driver", name === "isTransaction" ? "inTx / withinTx" : name === "location" ? "db.ts 中的 SQLite 文件位置入口" : "db.ts 中的 SQLite 专用能力入口");
          }
        }
      }
      if (!embedded && ts.isFunctionLike(node) && "body" in node && node.body) {
        const async = ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
        result.functions[async ? "async" : "sync"]++;
      }
      if (ts.isNewExpression(node)) {
        const symbol = embedded ? undefined : symbolOf(node.expression);
        if (symbol?.name === "DatabaseSync" || /(?:^|\.)DatabaseSync$/.test(node.expression.getText(source))) {
          result.connections.push(location(node));
          direct(node, "connection", "openSqliteFile（无迁移）或 openDb");
        }
      }
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === "migrations" && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
        const base = locals.get("BASELINE_VERSION");
        const offset = base && ts.isNumericLiteral(base) ? Number(base.text) : 0;
        migrationItems(node.initializer)!.forEach((element, i) => add(element, "migration", element, offset + i + 1));
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
        const symbol = !embedded && ts.isIdentifier(name) && helperNames.has(name.text) ? symbolOf(name) : undefined;
        const declaration = symbol?.valueDeclaration;
        const entry = !embedded && ts.isIdentifier(name) && entryNames.has(name.text) ? symbol ?? symbolOf(name) : undefined;
        if (entry && entry.valueDeclaration?.getSourceFile().fileName === database?.fileName) result.entryCalls.push({ ...location(node), name: entry.name });
        const sqlIndex = symbol ? parameterIndex(node, symbol) : undefined;
        if (sqlIndex !== undefined && node.arguments[sqlIndex]) add(node.arguments[sqlIndex], declaration?.getSourceFile().fileName === database?.fileName ? "helper" : "forwarded", node);
        const access = accessOf(callee);
        if (access && ["prepare", "exec"].includes(access.name) && node.arguments[0]) {
          const receiver = access.receiver;
          const sqliteReceiver = embedded ? handles.has(receiver.getText(source)) : databaseCall(node);
          if (sqliteReceiver) {
            add(node.arguments[0], access.name as "prepare" | "exec", node);
            direct(node, access.name as "prepare" | "exec", access.name === "prepare" ? "one / all / run / iterate；循环复用用 stmt" : "exec（脚本 / DDL）、tx / withinTx（事务）或 sqliteExec（文件管理）");
          }
        }
        if (access && DRIVER_METHODS.includes(access.name)) {
          const receiver = embedded ? handles.has(access.receiver.getText(source)) : checker.getTypeAtLocation(access.receiver).getSymbol()?.name;
          if (receiver === "DatabaseSync" || receiver === "StatementSync" || receiver === true) direct(node, "driver", "db.ts 中的 SQLite 专用能力入口");
        }
        if (!embedded && name.getText(source) === "backup" && symbolOf(name)?.name === "backup" && symbolOf(name)?.declarations?.some(d => d.getSourceFile().fileName.endsWith("sqlite.d.ts"))) direct(node, "driver", "db.ts 中的 SQLite 文件备份入口");
      }
      const property = accessOf(node);
      if (property && ["isTransaction", "location", "prepare", "exec"].includes(property.name)) {
        const receiver = embedded ? handles.has(property.receiver.getText(source)) : checker.getTypeAtLocation(property.receiver).getSymbol()?.name === "DatabaseSync";
        if (receiver) {
          if (property.name === "isTransaction" || property.name === "location") direct(node, property.name === "isTransaction" ? "isTransaction" : "driver", property.name === "isTransaction" ? "inTx / withinTx" : "db.ts 中的 SQLite 文件位置入口");
          else if (!(ts.isCallExpression(node.parent) && node.parent.expression === node)) direct(node, property.name as "prepare" | "exec", "stmt / exec；不要借出驱动方法");
        }
      }
      if (ts.isObjectLiteralExpression(node) && jobs.has(node)) add(jobs.get(node)!, "job", node);
      // Embedded JS is code, not one large SQL literal; scan its literals separately.
      const embeddedScript = !embedded && (literal(node) || ts.isTemplateExpression(node)) && /(?:from\s*|(?:require|getBuiltinModule)\s*\()\s*['"]node:sqlite['"]/.test(node.getText(source));
      if (embeddedScript && (literal(node) || ts.isTemplateExpression(node))) {
        const raw = (part: ts.TemplateLiteralLikeNode) => part.rawText ?? part.text;
        const text = ts.isNoSubstitutionTemplateLiteral(node) ? raw(node) : ts.isStringLiteral(node) ? node.text : raw(node.head) + node.templateSpans.map(s => "undefined" + raw(s.literal)).join("");
        scan(ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS), file, true, source.getLineAndCharacterOfPosition(node.getStart(source)).line);
      }
      if (!embeddedScript && (literal(node) || ts.isTemplateExpression(node))) {
        const sql = skeleton(node);
        if (looksLikeSql(sql)) result.literals.push({ ...location(node), column: source.getLineAndCharacterOfPosition(node.getStart(source)).character + 1, sql, static: literal(node), kind: kindOf(sql), sqlite: sqliteFeatures(sql).sort() });
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  for (const file of files) scan(program.getSourceFile(file)!, slash(relative(root, file)));
  // A migration may now come from a different file than its predecessor. Keep version order.
  result.statements.sort((a, b) => (a.migration ?? 0) - (b.migration ?? 0) || a.file.localeCompare(b.file, "en") || a.line - b.line);
  result.literals.sort((a, b) => a.file.localeCompare(b.file, "en") || a.line - b.line || a.column - b.column);
  return result;
}

export interface BaselineMetric { count: number; files: Record<string, number> }
export interface Baseline { version: 2; metrics: Record<string, BaselineMetric> }
export function createBaseline(inventory: Inventory): Baseline {
  const metrics: Baseline["metrics"] = {};
  const put = (name: string, entries: Location[]) => {
    const files: Record<string, number> = {};
    for (const entry of entries) files[entry.file] = (files[entry.file] ?? 0) + 1;
    metrics[name] = { count: entries.length, files };
  };
  put("connections", inventory.connections);
  put("direct-prepare", inventory.statements.filter(e => e.origin === "prepare" && !SQL_ENTRIES.has(e.file)));
  put("direct-exec", inventory.statements.filter(e => e.origin === "exec" && !SQL_ENTRIES.has(e.file)));
  for (const kind of ["prepare", "exec", "connection", "isTransaction", "driver"] as const) {
    for (const scope of ["sqlite-file", "other", "exception"] as const) put(`${scope}-${kind}`, inventory.direct.filter(e => e.kind === kind && e.scope === scope));
  }
  put("sqlite-file-modules", SQLITE_FILE_MODULES.map(e => ({ file: e.file, line: 1 })));
  put("exceptions", DIRECT_SQL_EXCEPTIONS.map(e => ({ file: `${e.file}:${e.kind}:${e.function ?? e.marker}`, line: 1 })));
  put("dynamic", inventory.statements.filter(e => !e.static));
  for (const { name } of SQLITE_PATTERNS) put(name, inventory.literals.filter(e => e.sqlite.includes(name)));
  return { version: 2, metrics };
}
export function compareBaseline(inventory: Inventory, baseline: Baseline): { errors: string[]; decreases: string[] } {
  const current = createBaseline(inventory);
  const errors: string[] = [], decreases: string[] = [];
  for (const e of DIRECT_SQL_EXCEPTIONS) if (!e.reason.trim() || !!e.function === !!e.marker) errors.push(`${e.file} 的 SQL 例外必须指定一个函数或行内标记，并写原因。`);
  for (const e of SQLITE_FILE_MODULES) if (!e.reason.trim()) errors.push(`${e.file} 的 SQLite 文件专用模块必须写原因。`);
  for (const e of inventory.direct) {
    if (e.scope === "other" || (e.kind === "connection" && e.scope === "sqlite-file" && !e.embedded)) {
      errors.push(`${e.file}:${e.line} 直接 ${e.kind}：改用 ${e.replacement}；其余模块必须为 0，更新基线也不放行。`);
    }
  }
  for (const [name, metric] of Object.entries(current.metrics)) {
    const old = baseline.metrics[name] ?? { count: 0, files: {} };
    if (name.startsWith("sqlite-file-") || name.startsWith("exception")) {
      for (const [file, count] of Object.entries(metric.files)) if (count > (old.files[file] ?? 0)) errors.push(`${name}: ${file} 从 ${old.files[file] ?? 0} 到 ${count}；专用模块和例外只减不增，修改清单与基线时写清原因。`);
    }
    if (metric.count > old.count) {
      const files = Object.entries(metric.files).filter(([file, count]) => count > (old.files[file] ?? 0)).map(([file, count]) => `${file} (+${count - (old.files[file] ?? 0)})`);
      errors.push(`${name}: 从 ${old.count} 到 ${metric.count}；新增在 ${files.join("、")}。改用标准 SQL / 统一数据库入口；确有必要时运行 node scripts/sql-inventory.ts --update-baseline，并在提交说明写原因。`);
    } else if (metric.count < old.count) decreases.push(`${name}: 从 ${old.count} 降到 ${metric.count}，可用 node scripts/sql-inventory.ts --update-baseline 下调基线。`);
  }
  return { errors, decreases };
}
function ranking(entries: Location[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.file, (counts.get(entry.file) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"));
}
export function renderMarkdown(inventory: Inventory): string {
  const entries = inventory.statements;
  const statics = entries.filter(e => e.static).length;
  const standard = entries.filter(e => e.static && !e.sqlite.length && ["select", "insert", "update", "delete"].includes(e.kind)).length;
  const percent = (n: number) => `${(entries.length ? 100 * n / entries.length : 0).toFixed(1)}%`;
  const rows: string[] = ["# SQL 清单", "", "由 `node scripts/sql-inventory.ts` 生成。扫描 `src/`、`plugins/`、`packages/` 的非测试 TypeScript，不连接数据库。逐条 JSON 用 `--json <路径>` 导出，不提交。", "",
    `共 **${entries.length}** 个 SQL 执行点或迁移项，涉及 **${ranking(entries).length}** 个文件；静态 **${statics}**（${percent(statics)}），动态 **${entries.length - statics}**（${percent(entries.length - statics)}）。扫描 ${inventory.filesScanned} 个文件。SQL 参数入口：${inventory.sqlExports.map(n => `\`${n}\``).join("、")}。`, "",
    "执行点按调用位置和迁移数组元素计，不按运行次数，也不把一个 exec/迁移里的多条 SQL 拆开。变量传入即算动态，即使能追到字符串初始化；插值统一记为 `${…}`，额外保留可见静态片段。", "",
    `方言基线按来源计数：共 **${inventory.literals.length}** 个像 SQL 的字符串或模板字面量，涉及 **${ranking(inventory.literals).length}** 个文件。每种写法在同一个字面量内只计一次，同一来源被多个执行点使用也只计一次；不同位置的相同文本分别计数。数组元素、push、join、对象字段和函数返回值中的 SQL 片段均在自身位置识别，不依赖执行点追踪。`, "",
    "直接 prepare/exec 包含 db.ts 内的参数转发和迁移派发。SQL 参数还沿自定义转发函数追到调用方，带 sql 的类型化任务对象也纳入清点，因此同一执行链可以有多个位置。嵌入的 node:sqlite 子进程脚本另经 AST 扫描，标记 embedded；迁移的 map/join 保留生成模板而不执行代码。", "",
    `静态、无已识别方言且为 DML 的“只换占位符”候选 **${standard}**（${percent(standard)}）。这是语法筛选估计，类型、排序和数据库语义仍需目标库预编译与回归；动态语句不会被判为完全标准。`, "",
    "## 按顶层目录", "", "| 目录 | 语句 | 静态 | 动态 | 文件 |", "| --- | ---: | ---: | ---: | ---: |"];
  for (const dir of ["src", "plugins", "packages"]) {
    const group = entries.filter(e => e.file.startsWith(dir + "/"));
    rows.push(`| ${dir} | ${group.length} | ${group.filter(e => e.static).length} | ${group.filter(e => !e.static).length} | ${ranking(group).length} |`);
  }
  rows.push("", "## SQLite 特有写法", "", "下表和方言基线均按来源字面量计数；执行点 JSON 的 sqlite 字段描述该执行点已展开的写法，用于翻译估算。两种口径不能相加。", "", "| 写法 | 来源字面量数 | 文件数 | 前 5 个文件（字面量数） |", "| --- | ---: | ---: | --- |");
  for (const { name } of SQLITE_PATTERNS) {
    const group = inventory.literals.filter(e => e.sqlite.includes(name)); const files = ranking(group);
    rows.push(`| ${name} | ${group.length} | ${files.length} | ${files.slice(0, 5).map(([f, n]) => `\`${f}\` (${n})`).join("、") || "—"} |`);
  }
  rows.push("", "## 动态语句按文件排行（前 30）", "", "| 文件 | 动态语句 |", "| --- | ---: |");
  for (const [file, n] of ranking(entries.filter(e => !e.static)).slice(0, 30)) rows.push(`| ${file} | ${n} |`);
  rows.push("", `## 直接开连接（${inventory.connections.length} 处）`, "", "| 文件 | 行 | 函数 | 嵌入脚本 |", "| --- | ---: | --- | --- |");
  for (const e of inventory.connections) rows.push(`| ${e.file} | ${e.line} | ${e.function ?? "模块顶层"} | ${e.embedded ? "是" : "否"} |`);
  rows.push("", "## 入口之外的直接调用", "", "其余模块必须为 0；专用模块与显式例外按基线只减不增。专用模块的非嵌入连接同样必须经 openSqliteFile。", "", "| 调用 | SQLite 文件专用模块 | 其余模块 | 显式例外 |", "| --- | ---: | ---: | ---: |");
  for (const kind of ["prepare", "exec", "connection", "isTransaction", "driver"] as const) rows.push(`| ${kind} | ${inventory.direct.filter(e => e.kind === kind && e.scope === "sqlite-file").length} | ${inventory.direct.filter(e => e.kind === kind && e.scope === "other").length} | ${inventory.direct.filter(e => e.kind === kind && e.scope === "exception").length} |`);
  rows.push("", "### SQLite 文件专用模块", "", "| 文件 | 理由 |", "| --- | --- |");
  for (const e of SQLITE_FILE_MODULES) rows.push(`| ${e.file} | ${e.reason} |`);
  rows.push("", "### 入口函数用量", "", "按入口外的源码调用位置计，含 SQLite 文件专用模块；句柄的 get/all/run/iterate 次数由实际循环决定，不计为再次编译。", "", "| 函数 | 调用位置 |", "| --- | ---: |");
  for (const name of [...new Set(inventory.entryCalls.map(e => e.name))].sort()) rows.push(`| ${name} | ${inventory.entryCalls.filter(e => e.name === name && !SQL_ENTRIES.has(e.file)).length} |`);
  rows.push("", "### 显式例外", "", ...(DIRECT_SQL_EXCEPTIONS.length ? DIRECT_SQL_EXCEPTIONS.map(e => `- ${e.file} · ${e.function ?? e.marker} · ${e.kind}：${e.reason}`) : ["无。快照子进程的三处连接属于专用模块内的嵌入脚本，保留原样。"]));
  const migrations = entries.filter(e => e.origin === "migration");
  rows.push("", `## 迁移中的 DDL（${migrations.length} 项迁移）`, "", "只统计 SQLite 基线之后追加的迁移，序号沿用 user_version。每项可同时包含 DDL 和数据搬迁。下表按迁移项统计已展开的表达式索引、触发器体和生成模板。经对象字段或函数返回值拼入的片段可能未展开，其方言仍在来源字面量表和基线中计数。", "", "| 写法 | 迁移项数 | 迁移序号 |", "| --- | ---: | --- |");
  for (const { name } of SQLITE_PATTERNS) {
    const group = migrations.filter(e => e.sqlite.includes(name));
    if (group.length) rows.push(`| ${name} | ${group.length} | ${group.map(e => e.migration).join(", ")} |`);
  }
  rows.push("", "## 覆盖范围", "", `执行点的静态片段通过 TypeScript 符号追踪变量初值、字符串相加、追加、分支和生成回调。SQL 参数沿转发函数向上追踪，包括嵌入模板或相加后再执行的参数；包含 ${entries.filter(e => e.origin === "forwarded").length} 个转发调用点和 ${entries.filter(e => e.origin === "job").length} 个任务对象。${entries.filter(e => e.sql === HOLE).length} 个执行位置完全未展开，其他带插值的骨架也在 JSON 中标记 unresolved。`, "",
    "来源字面量独立扫描，以 SQL 起始关键字、条件/排序等子句，或带 SQL 语法字符的已识别方言筛选。纯表名、纯列名和拼在不同字面量之间才形成的方言词可能漏掉；SQL 形状的示例或数据文本也会保守计入。来源记录含行、列、骨架和写法，在 JSON 的 literals 中，不增加执行点总数。", "",
    "直接 prepare/exec 调用和解构借出共用方法签名判断：识别 node:sqlite 声明或首参数接收字符串的结构类型；直接调用另按 SQL 关键字开头的实参兜底。RegExp.exec 始终排除，结构相同的其他 API 可能保守计入。", "",
    "对象解构覆盖匿名类型、Pick、泛型约束、交叉类型、重命名及函数参数；计算键支持字符串字面量和字符串常量。isTransaction、location 和其他驱动能力借出按 node:sqlite 的 DatabaseSync / StatementSync 声明识别。catch 的 unknown/any 无法静态溯源，不在解构识别范围。db.ts 自身不纳入入口外直接调用。", "",
    "执行点清单仍不展开数组 push/join、对象字段、任意函数返回值和运行时配置，不保证列出完整语句或全部执行调用；这些位置的独立 SQL 字面量会受方言基线约束。外部文件、跨语言脚本和纯运行时生成的写法不在此检查范围。SQLite 子进程脚本经单独 AST 扫描，外层脚本文本不重复计数；识别表在 SQLITE_PATTERNS 常量中，other-sqlite 收录目录表、扩展函数、IS 参数比较等可疑方言。", "");
  return rows.join("\n");
}
function main(args: string[]) {
  const allowed = new Set(["--check", "--update-baseline", "--json"]);
  let jsonPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (!allowed.has(args[i])) throw new Error(`未知参数：${args[i]}`);
    if (args[i] === "--json") { jsonPath = args[++i]; if (!jsonPath || jsonPath.startsWith("--")) throw new Error("--json 需要输出路径"); }
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const inventory = collectInventory(root);
  const baselinePath = join(root, "scripts/sql-baseline.json");
  if (args.includes("--update-baseline")) writeFileSync(baselinePath, JSON.stringify(createBaseline(inventory), null, 2) + "\n");
  if (args.includes("--check")) {
    const comparison = compareBaseline(inventory, JSON.parse(readFileSync(baselinePath, "utf8")) as Baseline);
    for (const note of comparison.decreases) console.warn(note);
    for (const error of comparison.errors) console.error(error);
    if (comparison.errors.length) process.exitCode = 1;
  } else if (!args.includes("--update-baseline")) writeFileSync(join(root, "docs/v2/kernel/db/sql-inventory.md"), renderMarkdown(inventory));
  if (jsonPath) writeFileSync(resolve(jsonPath), JSON.stringify(inventory, null, 2) + "\n");
  console.log(`SQL ${inventory.statements.length}；静态 ${inventory.statements.filter(e => e.static).length}；动态 ${inventory.statements.filter(e => !e.static).length}；连接 ${inventory.connections.length}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
