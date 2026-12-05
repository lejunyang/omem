import ts from "typescript";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
export interface Inventory {
  version: 1;
  filesScanned: number;
  sqlExports: string[];
  functions: { sync: number; async: number };
  statements: SqlEntry[];
  connections: Location[];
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
function kindOf(sql: string): SqlKind {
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
  if (database) for (const declaration of database.statements) {
    if (ts.isFunctionDeclaration(declaration) && declaration.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      // SQL-taking exports; tx/withinTx accept callbacks, openDb accepts a path.
      if (declaration.parameters.some(p => ts.isIdentifier(p.name) && p.name.text === "sql")) sqlExports.push(declaration.name!.text);
    }
  }
  const result: Inventory = { version: 1, filesScanned: files.length, sqlExports, functions: { sync: 0, async: 0 }, statements: [], connections: [] };
  const symbolOf = (node: ts.Node) => {
    const symbol = checker.getSymbolAtLocation(node);
    return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  // Follow SQL parameters through local wrappers and typed worker jobs without executing code.
  const wrappers = new Map<ts.Symbol, number>();
  const jobs = new Map<ts.ObjectLiteralExpression, ts.Expression>();
  const calls: ts.CallExpression[] = [];
  const imports: ts.ImportSpecifier[] = [];
  function registerParameter(value: ts.Expression) {
    if (!ts.isIdentifier(value)) return;
    const symbol = ts.isShorthandPropertyAssignment(value.parent) ? checker.getShorthandAssignmentValueSymbol(value.parent) : symbolOf(value);
    const parameter = symbol?.valueDeclaration;
    if (!parameter || !ts.isParameter(parameter)) return;
    const fn = parameter.parent;
    const owner = ts.isFunctionDeclaration(fn) ? fn.name : (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent) ? fn.parent.name : undefined;
    const callable = owner ? symbolOf(owner) : undefined;
    if (callable) wrappers.set(callable, fn.parameters.indexOf(parameter));
  }
  for (const file of files) {
    const source = program.getSourceFile(file)!;
    const index = (node: ts.Node) => {
      if (ts.isImportSpecifier(node)) imports.push(node);
      if (ts.isCallExpression(node)) {
        calls.push(node);
        const callee = node.expression;
        if (ts.isPropertyAccessExpression(callee) && ["prepare", "exec"].includes(callee.name.text) && checker.getTypeAtLocation(callee.expression).getSymbol()?.name === "DatabaseSync" && node.arguments[0]) registerParameter(node.arguments[0]);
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
      const index = wrappers.get(symbolOf(name)!);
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
    const location = (node: ts.Node): Location => ({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 + baseLine, function: enclosingFunction(node), ...embedded ? { embedded: true } : {} });
    function add(node: ts.Expression, origin: SqlEntry["origin"], site: ts.Node, migration?: number) {
      const pieces = [...new Set(fragments(node))];
      const visible = skeleton(node);
      const sql = visible === HOLE ? pieces.filter(p => kindOf(p) !== "other").sort((a, b) => b.length - a.length)[0] ?? visible : visible;
      const sqlite = [...new Set([sql, ...pieces].flatMap(sqliteFeatures))].sort();
      result.statements.push({ ...location(site), origin, sql, static: literal(node), kind: kindOf(sql === HOLE ? pieces.find(p => kindOf(p) !== "other") ?? sql : sql), sqlite, fragments: pieces, unresolved: sql.includes(HOLE), ...migration !== undefined ? { migration } : {} });
    }
    function visit(node: ts.Node) {
      if (!embedded && ts.isFunctionLike(node) && "body" in node && node.body) {
        const async = ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword);
        result.functions[async ? "async" : "sync"]++;
      }
      if (ts.isNewExpression(node)) {
        const symbol = embedded ? undefined : symbolOf(node.expression);
        if (symbol?.name === "DatabaseSync" || /(?:^|\.)DatabaseSync$/.test(node.expression.getText(source))) result.connections.push(location(node));
      }
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === "migrations" && node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
        node.initializer.elements.forEach((element, i) => add(element, "migration", element, i + 1));
      }
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
        const symbol = !embedded && ts.isIdentifier(name) && helperNames.has(name.text) ? symbolOf(name) : undefined;
        const declaration = symbol?.valueDeclaration;
        const sqlIndex = symbol ? wrappers.get(symbol) : undefined;
        if (sqlIndex !== undefined && node.arguments[sqlIndex]) add(node.arguments[sqlIndex], declaration?.getSourceFile().fileName === database?.fileName ? "helper" : "forwarded", node);
        if (ts.isPropertyAccessExpression(callee) && ["prepare", "exec"].includes(callee.name.text) && node.arguments[0]) {
          const receiver = callee.expression;
          const type = embedded ? undefined : checker.getTypeAtLocation(receiver);
          const sqliteReceiver = embedded ? handles.has(receiver.getText(source)) : type?.getSymbol()?.name === "DatabaseSync";
          if (sqliteReceiver) add(node.arguments[0], callee.name.text as "prepare" | "exec", node);
        }
      }
      if (ts.isObjectLiteralExpression(node) && jobs.has(node)) add(jobs.get(node)!, "job", node);
      // Embedded JS sent to workers/SSH: parse literals containing the SQLite import as code.
      if (!embedded && (literal(node) || ts.isTemplateExpression(node)) && /(?:from\s*|(?:require|getBuiltinModule)\s*\()\s*['"]node:sqlite['"]/.test(node.getText(source))) {
        const raw = (part: ts.TemplateLiteralLikeNode) => part.rawText ?? part.text;
        const text = ts.isNoSubstitutionTemplateLiteral(node) ? raw(node) : ts.isStringLiteral(node) ? node.text : raw(node.head) + node.templateSpans.map(s => "undefined" + raw(s.literal)).join("");
        scan(ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS), file, true, source.getLineAndCharacterOfPosition(node.getStart(source)).line);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  for (const file of files) scan(program.getSourceFile(file)!, slash(relative(root, file)));
  result.statements.sort((a, b) => a.file.localeCompare(b.file, "en") || a.line - b.line);
  return result;
}

export interface BaselineMetric { count: number; files: Record<string, number> }
export interface Baseline { version: 1; metrics: Record<string, BaselineMetric> }
export function createBaseline(inventory: Inventory): Baseline {
  const metrics: Baseline["metrics"] = {};
  const put = (name: string, entries: Location[]) => {
    const files: Record<string, number> = {};
    for (const entry of entries) files[entry.file] = (files[entry.file] ?? 0) + 1;
    metrics[name] = { count: entries.length, files };
  };
  put("connections", inventory.connections);
  put("direct-prepare", inventory.statements.filter(e => e.origin === "prepare" && e.file !== "src/core/db.ts"));
  put("direct-exec", inventory.statements.filter(e => e.origin === "exec" && e.file !== "src/core/db.ts"));
  put("dynamic", inventory.statements.filter(e => !e.static));
  for (const { name } of SQLITE_PATTERNS) put(name, inventory.statements.filter(e => e.sqlite.includes(name)));
  return { version: 1, metrics };
}
export function compareBaseline(inventory: Inventory, baseline: Baseline): { errors: string[]; decreases: string[] } {
  const current = createBaseline(inventory);
  const errors: string[] = [], decreases: string[] = [];
  for (const [name, metric] of Object.entries(current.metrics)) {
    const old = baseline.metrics[name] ?? { count: 0, files: {} };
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
    "计数按调用位置和迁移数组元素，不按运行次数，也不把一个 exec/迁移里的多条 SQL 拆开。每种特有写法在同一条内只计一次，多个类别可以重叠。变量传入即算动态，即使能追到字符串初始化；插值统一记为 `${…}`，额外保留可见静态片段。", "",
    "直接 prepare/exec 包含 db.ts 内的参数转发和迁移派发。SQL 参数还沿自定义转发函数追到调用方，带 sql 的类型化任务对象也纳入清点，因此同一执行链可以有多个位置。嵌入的 node:sqlite 子进程脚本另经 AST 扫描，标记 embedded；迁移的 map/join 保留生成模板而不执行代码。", "",
    `静态、无已识别方言且为 DML 的“只换占位符”候选 **${standard}**（${percent(standard)}）。这是语法筛选估计，类型、排序和数据库语义仍需目标库预编译与回归；动态语句不会被判为完全标准。`, "",
    "## 按顶层目录", "", "| 目录 | 语句 | 静态 | 动态 | 文件 |", "| --- | ---: | ---: | ---: | ---: |"];
  for (const dir of ["src", "plugins", "packages"]) {
    const group = entries.filter(e => e.file.startsWith(dir + "/"));
    rows.push(`| ${dir} | ${group.length} | ${group.filter(e => e.static).length} | ${group.filter(e => !e.static).length} | ${ranking(group).length} |`);
  }
  rows.push("", "## SQLite 特有写法", "", "| 写法 | 条数 | 文件数 | 前 5 个文件（条数） |", "| --- | ---: | ---: | --- |");
  for (const { name } of SQLITE_PATTERNS) {
    const group = entries.filter(e => e.sqlite.includes(name)); const files = ranking(group);
    rows.push(`| ${name} | ${group.length} | ${files.length} | ${files.slice(0, 5).map(([f, n]) => `\`${f}\` (${n})`).join("、") || "—"} |`);
  }
  rows.push("", "## 动态语句按文件排行（前 30）", "", "| 文件 | 动态语句 |", "| --- | ---: |");
  for (const [file, n] of ranking(entries.filter(e => !e.static)).slice(0, 30)) rows.push(`| ${file} | ${n} |`);
  rows.push("", `## 直接开连接（${inventory.connections.length} 处）`, "", "| 文件 | 行 | 函数 | 嵌入脚本 |", "| --- | ---: | --- | --- |");
  for (const e of inventory.connections) rows.push(`| ${e.file} | ${e.line} | ${e.function ?? "模块顶层"} | ${e.embedded ? "是" : "否"} |`);
  const migrations = entries.filter(e => e.origin === "migration");
  rows.push("", `## 迁移中的 DDL（${migrations.length} 项迁移）`, "", "一项迁移可同时包含 DDL 和数据搬迁。下表列迁移项中的写法，包含表达式索引、触发器体和生成模板；条数仍按迁移项计。", "", "| 写法 | 迁移项数 | 迁移序号 |", "| --- | ---: | --- |");
  for (const { name } of SQLITE_PATTERNS) {
    const group = migrations.filter(e => e.sqlite.includes(name));
    if (group.length) rows.push(`| ${name} | ${group.length} | ${group.map(e => e.migration).join(", ")} |`);
  }
  rows.push("", "## 覆盖范围", "", `静态片段通过 TypeScript 符号追踪变量初值、字符串相加、追加、分支和生成回调。SQL 参数沿转发函数向上追踪，包含 ${entries.filter(e => e.origin === "forwarded").length} 个转发调用点和 ${entries.filter(e => e.origin === "job").length} 个任务对象。未知函数返回值、运行时配置、任意数据流与跨语言脚本不执行、不求值；${entries.filter(e => e.sql === HOLE).length} 个位置完全未展开，其他带插值的骨架也在 JSON 中标记 unresolved。SQLite 识别表在脚本的 SQLITE_PATTERNS 常量中，可继续补充；other-sqlite 收录目录表、扩展函数、IS 参数比较等可疑方言。`, "");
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
  } else if (!args.includes("--update-baseline")) writeFileSync(join(root, "docs/v2/sql-inventory.md"), renderMarkdown(inventory));
  if (jsonPath) writeFileSync(resolve(jsonPath), JSON.stringify(inventory, null, 2) + "\n");
  console.log(`SQL ${inventory.statements.length}；静态 ${inventory.statements.filter(e => e.static).length}；动态 ${inventory.statements.filter(e => !e.static).length}；连接 ${inventory.connections.length}`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
