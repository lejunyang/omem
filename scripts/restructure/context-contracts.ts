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
import type { ConsumerDeclaration, ContextDeclaration } from "../../src/kernel/modules/context-types.ts";

export type Direction = "read" | "write";
// 只取守卫使用的字段，注入声明由其他交办迁移。
export interface Kind {
  id: string;
  /** 缺省按可关处理；不可关的种类（材料、检索、待决）不要求宿主授出的工具和只碰它们的工具映射。 */
  switchable?: boolean;
  /** 声明所在的提供方目录：这里对本目录种类的读写是提供方自己的存储实现。repositoryInput 填，测试可省。 */
  directory?: string;
  storage: ContextDeclaration["storage"];
  read: { tools?: readonly string[] };
  write: { tools: readonly string[] };
}
export interface Consumer {
  directory: string;
  /** 同目录有几个消费者时按 declaration.files 定位。 */
  declaration: ConsumerDeclaration;
}
/** `granted`：宿主在 prepareRun 里统一加给这个角色、角色自己没写的工具。 */
export interface RoleTools { name: string; file: string; tools: string[]; line?: number; granted?: string[] }
export interface Input {
  kinds: Kind[];
  consumers: Consumer[];
  roles: RoleTools[];
  sources: { file: string; text: string }[];
  /** 不传时用 NOT_KNOWLEDGE_TOOLS。 */
  excluded?: Readonly<Record<string, string>>;
}
export interface Evidence {
  file: string;
  line: number;
  detail: string;
}
/** `undetermined`：访问了有子类的共用表、没匹配上任何子类的 where，只算了父种类。 */
export interface Access extends Evidence { direction: Direction; kinds: string[]; consumer?: string; undetermined?: boolean }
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
  /** 访问了有子类的共用表、SQL 没匹配上任何子类的 where，只算父种类（按消费者）。 */
  subsetUndetermined: Evidence[];
  /** 宿主统一授出、映射到可关种类的工具：关种类时由有效集合撤工具，不要求每个消费者声明。 */
  hostGranted: (Evidence & { consumer: string; direction: Direction; kind: string; tool: string })[];
  /** 静态读写只碰到不可关种类、又没有声明映射的工具。 */
  coreOnlyTools: string[];
  /** 排除表里、确实被判成知识工具的项。 */
  excludedTools: string[];
  /** 路径算不出、又看不出和知识文件有关的文件访问条数。 */
  nonKnowledgeFiles: number;
  /** 提供方目录里对本目录种类的读写条数（自己的存储实现，不归消费者）。 */
  providerOwn: number;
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

/** 小写、去掉别名前缀和运算符两侧空白，让 `s.kind = 'chat'` 和 `kind='chat'` 写法一致。 */
const normalizeSql = (text: string) => text.toLowerCase().replace(/\b[a-z_]\w*\.(?=[a-z_])/g, "").replace(/\s*(=|<>|!=|>=|<=|\(|\)|,)\s*/g, "$1").replace(/\s+/g, " ").trim();
const likeRegex = (pattern: string) => new RegExp("^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*").replace(/_/g, ".") + "$");
/** 匹配的右括号；没有时到结尾。open 为 -1 时是整段。 */
function closing(masked: string, open: number): number {
  for (let i = open + 1, depth = 1; i < masked.length; i++) {
    if (masked[i] === "(") depth++;
    else if (masked[i] === ")" && !--depth) return i;
  }
  return masked.length;
}
/** 只留这一层的字符，里层括号的内容换成空格。 */
function sameLevel(masked: string, start: number, end: number): string {
  let depth = 0, out = "";
  for (let i = start; i < end; i++) {
    if (masked[i] === ")") depth--;
    out += depth > 0 ? " " : masked[i];
    if (masked[i] === "(") depth++;
  }
  return out;
}
/**
 * 规整后 SQL 里能确定在限制行的谓词（起止位置）：只看唯一的最外层 where，按布尔 and 拆开（between 里的 and 不算），
 * 整段是括号分组的往里接着拆。哪一层出现 or、case，整层都不认；有 union 或几个最外层 where 的整句不认。
 * 拆出来的每一段原样返回，调用方要整段精确匹配才算，not、比较的一侧、函数参数、子查询自然都对不上。
 */
function conjuncts(masked: string): [number, number][] {
  const top = sameLevel(masked, 0, masked.length);
  const wheres = [...top.matchAll(/\bwhere\b/g)];
  if (wheres.length !== 1 || /\b(?:union|except|intersect)\b/.test(top)) return [];
  const start = wheres[0].index + "where".length, tail = /\b(?:group|order|limit|having|window|returning)\b|;/g;
  tail.lastIndex = start;
  const result: [number, number][] = [];
  const split = (from: number, to: number) => {
    const level = sameLevel(masked, from, to);
    if (/\b(?:or|case|when|then|else|end)\b|<dynamic>/.test(level)) return;
    const parts: [number, number][] = [];
    let at = from, between = 0;
    for (const m of level.matchAll(/\b(between|and)\b/g)) {
      if (m[1] === "between") between++;
      else if (between) between--;
      else { parts.push([at, from + m.index]); at = from + m.index + "and".length; }
    }
    parts.push([at, to]);
    for (let [s, e] of parts) {
      while (masked[s] === " ") s++;
      while (e > s && masked[e - 1] === " ") e--;
      if (masked[s] !== "(" || closing(masked, s) !== e - 1) result.push([s, e]);
      else if (!/^\((?:select|with|values)\b/.test(masked.slice(s))) split(s + 1, e - 1);
    }
  };
  split(start, tail.exec(top)?.index ?? masked.length);
  return result;
}
/**
 * 子类的 where：每一项是一种取法（项之间“或”），一项里用 and 连接的条件都要在 SQL 里作为一个完整的正向谓词出现（见 conjuncts）。
 * `列 = '值'` 认同列的 `=` / `in (…)`；`列 like '模式'` 另外认同列的 like 和范围下界（`>=`）落在模式里。
 * 别的写法按规整后的原文整段比。
 */
export function whereMatches(sql: string, where: readonly string[]): boolean {
  const text = normalizeSql(sql), masked = text.replace(/'(?:''|[^'])*'/g, m => "'" + "_".repeat(m.length - 2) + "'");
  const predicates = conjuncts(masked).map(([s, e]) => text.slice(s, e));
  const condition = (raw: string) => {
    const cond = normalizeSql(raw), parsed = /^([a-z_]\w*)(=| like )'((?:''|[^'])*)'$/.exec(cond);
    if (!parsed) return predicates.includes(cond);
    const [, column, op, value] = parsed, like = op === " like ";
    const accepts = (candidate: string) => like ? likeRegex(value).test(candidate) : candidate === value;
    const scalar = new RegExp(`^${column}(=| like |>=)'((?:''|[^'])*)'$`), list = new RegExp(`^${column} in\\(('(?:''|[^'])*'(?:,'(?:''|[^'])*')*)\\)$`);
    return predicates.some(p => {
      const s = scalar.exec(p), l = list.exec(p);
      return s ? (like || s[1] === "=") && accepts(s[2]) : !!l && [...l[1].matchAll(/'((?:''|[^'])*)'/g)].some(v => accepts(v[1]));
    });
  };
  return where.some(alternative => alternative.split(/\s+and\s+/i).every(condition));
}

/**
 * prepareRun 给角色统一加的工具（src/kernel/agent/run/prepare.ts 236–239 加技能、249 加 wait_answer 给所有非访客；
 * 241、244、246、248 给主助手和档案）。映射到不可关种类时不算缺口，映射到可关种类时单列为“宿主授出”。
 */
export const HOST_GRANTED_TOOLS = {
  nonGuest: ["list_skills", "read_skill", "wait_answer"],
  assistant: ["ask_agent", "list_ai_backends", "ask_user", "suggest_next", "withdraw_ask", "write_file", "wake", "cancel_wake"],
} as const;
const GUEST_ROLES = ["guest", "gatekeeper"];

/**
 * 被判成知识工具、其实不读写任何知识的工具。每项写一句原因；不超过 30 项，不许整组兜底。
 * 判定只看工具 handler 静态能走到的读写；这里列的是走到了知识表、但只为取数校验或附带记录的。
 */
export const NOT_KNOWLEDGE_TOOLS: Readonly<Record<string, string>> = {
  add_users: "只读本轮消息的提问人和会话渠道，判断谁能加人（lark/tools/administration.ts 122、134）",
  dispatch_work: "只查会话渠道和触发消息 id，把结果发回原处（app/tools/delegation.ts 150、155）",
  run_agent: "同 dispatch_work：只查会话渠道和触发消息 id 做回投（app/tools/delegation.ts 150、155）",
  lark_react: "按消息 id 查它所在的群再加表情（lark/tools/delivery.ts 45）",
  request_command_approval: "按回复的消息 id 查群，审批卡发回原处（lark/tools/delivery.ts 45）",
  retry_code_progress: "只查会话渠道重发编码进度卡（lark/cards/lark-code-progress.ts 261）",
  pass_to_turn: "只看消息上前台已接手的标记（chat/front-desk.ts 212）",
  propose_mock_change: "沿会话父链找提议归属的会话（mocks/proposals.ts 97）",
  say: "读本会话里还没答的提问消息，决定回到哪一条（chat/say.ts 44）",
  start_separate: "查话题会话、给移走的消息打标记，是会话本身的投递（lark/bot/lark-bots.ts 201、chat/front-separate.ts 53）",
  lark_doc_fetch: "只按本轮消息查提问人做授权（lark/tools/documents.ts 283）；另读材料（不可关）",
  lark_doc_update: "只按本轮消息查提问人做授权（lark/tools/documents.ts 283）；另读审批待决（不可关）",
  lark_invite: "只查会话设置决定拉人方式（lark/tools/invites.ts 48）；另读拉人审批的待决（不可关）",
};
export function checkExclusions(table: Readonly<Record<string, string>>): void {
  const entries = Object.entries(table);
  if (entries.length > 30) throw new Error(`排除表 ${entries.length} 项，超过 30 项`);
  for (const [tool, reason] of entries) if (!reason.trim()) throw new Error(`排除表的 ${tool} 没写原因`);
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
/** `reexports`：`export { a as b } from "./x.ts"` 记 b → x.ts 的 a；不带 from 的 `export { a as b }` 记 b → 本文件的 a。`stars`：`export * from` 的目标。 */
interface FileInfo {
  file: string; ast: ts.SourceFile; imports: Map<string, Binding>; scopes: Map<ts.Node, Map<string, ts.Node>>; exports: Map<string, ts.Node>;
  reexports: Map<string, { target: string; name: string }>; stars: string[];
}

/** 词法绑定用于防止同名参数被当成数据库入口；不追动态导入和别名。 */
function indexFile(file: string, text: string): FileInfo {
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
function local(info: FileInfo, node: ts.Node, name: string): ts.Node | undefined {
  for (let at: ts.Node | undefined = node; at; at = at.parent) {
    const found = info.scopes.get(at)?.get(name);
    if (found) return found;
  }
}
/** `import("<字符串常量>")` 的目标；参数算不出时返回 undefined。 */
function importTarget(info: FileInfo, node: ts.Expression | undefined): string | undefined {
  if (!node) return;
  node = unwrap(node);
  if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
  const arg = node.arguments[0];
  if (!arg || !ts.isStringLiteralLike(arg)) return;
  return arg.text.startsWith(".") ? posix.normalize(posix.join(posix.dirname(info.file), arg.text)) : arg.text;
}
/** 解构出来的名字所在的变量声明（嵌套解构也往上找）。 */
function rootDeclaration(node: ts.Node): ts.Node {
  while (ts.isBindingElement(node)) node = node.parent.parent;
  return node;
}
/** `import("<字符串常量>").then(m => …)` / `.then(({ f }) => …)` 的回调参数：返回模块目标。 */
function thenModule(info: FileInfo, parameter: ts.Node): string | undefined {
  if (!ts.isParameter(parameter)) return;
  const callback = parameter.parent;
  if (!(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) || callback.parameters[0] !== parameter) return;
  const call = callback.parent;
  if (!ts.isCallExpression(call) || call.arguments[0] !== callback || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "then") return;
  return importTarget(info, call.expression.expression);
}
function binding(info: FileInfo, node: ts.Expression): Binding | undefined {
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
/** 目标文件导出的 name 落在哪个声明上：先找本文件的顶层声明，再沿 re-export、`export *` 往下找（防环）。 */
function exportedDeclaration(infos: Map<string, FileInfo>, target: string, name: string, seen = new Set<string>()): ts.Node | undefined {
  const info = infos.get(target);
  if (!info || seen.has(target + ":" + name)) return;
  seen.add(target + ":" + name);
  const own = info.exports.get(name);
  if (own) return own;
  const re = info.reexports.get(name);
  if (re?.target === info.file) {
    const imported = info.imports.get(re.name);
    return info.exports.get(re.name) ?? (imported?.target ? exportedDeclaration(infos, imported.target, imported.name, seen) : undefined);
  }
  if (re) return exportedDeclaration(infos, re.target, re.name, seen);
  for (const star of info.stars) {
    const found = exportedDeclaration(infos, star, name, seen);
    if (found) return found;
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

/** 宿主的通用表，不是哪种知识，不能列进任何种类的存储。 */
export const HOST_TABLES = ["kv"];
export function collectContracts(input: Input): Inventory {
  checkExclusions(input.excluded ?? NOT_KNOWLEDGE_TOOLS);
  for (const kind of input.kinds) for (const table of [...(kind.storage.tables ?? []), ...(kind.storage.subsetOf ?? []).flatMap(s => s.tables)])
    if (HOST_TABLES.includes(table)) throw new Error(`种类 ${kind.id} 的存储列了宿主通用表 ${table}`);
  const restore = clearContextRegistryForTests();
  try {
    // 登记表只消费 storage/read.tools/write.tools；沿用现有聚合，不复制映射逻辑。
    for (const kind of input.kinds) registerContext("scan", [{ ...kind, label: kind.id, switchable: false, scopes: [],
      read: { ...kind.read, search: false, injections: [] }, origin: { refs: [], reader: "scan" }, version: [], maintenance: [], promotion: [] }]);
    validateContextRegistry();
    return analyze(input);
  } finally { restore(); }
}
const push = <T>(map: Map<string, T[]>, key: string, value: T) => map.set(key, [...(map.get(key) ?? []), value]);
function analyze(input: Input): Inventory {
  const infos = new Map(input.sources.map(source => [normalized(source.file), indexFile(normalized(source.file), source.text)]));
  const excluded = input.excluded ?? NOT_KNOWLEDGE_TOOLS;
  const switchable = new Map(input.kinds.map(kind => [kind.id, kind.switchable !== false]));
  // 表 → 独占它的种类；共用表 → 以它为父表的子类（带 where）。
  const tables = new Map<string, string[]>(), subsets = new Map<string, { kind: string; parent: string; where: readonly string[] }[]>();
  const files = input.kinds.flatMap(kind => (kind.storage.files ?? []).map(pattern => ({ kind: kind.id, pattern, regex: patternRegex(pattern) })));
  for (const kind of input.kinds) {
    for (const table of kind.storage.tables ?? []) push(tables, table.toLowerCase(), kind.id);
    for (const entry of kind.storage.subsetOf ?? []) for (const table of entry.tables) push(subsets, table.toLowerCase(), { kind: kind.id, parent: entry.kind, where: entry.where ?? [] });
  }
  const kindsOfTable = (table: string, sql: string) => {
    const owners = tables.get(table) ?? [], candidates = subsets.get(table) ?? [];
    const matched = candidates.filter(c => c.where.length && whereMatches(sql, c.where));
    if (!matched.length) return { kinds: owners, undetermined: candidates.length > 0 };
    const parents = new Set(matched.map(m => m.parent));
    return { kinds: [...owners.filter(o => !parents.has(o)), ...matched.map(m => m.kind)], undetermined: false };
  };
  // 提供方目录（声明所在目录）→ 本目录声明的种类。
  const providers = new Map<string, Set<string>>();
  for (const kind of input.kinds) if (kind.directory) providers.set(kind.directory, new Set([...(providers.get(kind.directory) ?? []), kind.id]));
  const providerOf = (file: string) => [...providers.keys()].filter(dir => file.startsWith(dir + "/")).sort((a, b) => b.length - a.length)[0];
  const ownKinds = (file: string) => providers.get(providerOf(file) ?? "") ?? new Set<string>();
  // 扫描范围：context / loops 的消费者目录，加上声明所在的提供方目录（含内核里的待决、档案）。
  const inScope = (file: string) => /^src\/(?:loops|context)\//.test(file) || providerOf(file) !== undefined;
  // 算不出的文件路径：只有本目录有种类声明了 storage.files，或者路径里出现 library / 已声明的文件目录名时才进歧义。
  const fileProviders = new Set(input.kinds.filter(kind => kind.directory && kind.storage.files?.length).map(kind => kind.directory!));
  const fileWords = new Set(["library", ...input.kinds.flatMap(kind => (kind.storage.files ?? []).flatMap(p => p.split("/").filter(s => s && !/[*<]/.test(s))))]);
  const knowledgePath = (info: FileInfo, arg: ts.Expression | undefined, value: string | undefined) => {
    if (fileProviders.has(providerOf(info.file) ?? "") || (arg && /library/i.test(arg.getText(info.ast)))) return true;
    const literals = [value ?? ""];
    if (arg) ts.forEachChild(arg, function collect(child) {
      if (ts.isStringLiteralLike(child)) literals.push(child.text);
      ts.forEachChild(child, collect);
    });
    if (arg && ts.isStringLiteralLike(arg)) literals.push(arg.text);
    return literals.some(text => text.split("/").some(segment => fileWords.has(segment)));
  };
  let nonKnowledgeFiles = 0, providerOwn = 0;
  const ambiguities: Evidence[] = [], accesses: Access[] = [], gaps: Gap[] = [], subsetUndetermined: Evidence[] = [], hostGranted: Inventory["hostGranted"] = [];
  const ambiguous = (node: ts.Node, info: FileInfo, detail: string) => ambiguities.push(location(node, info.file, detail));
  const effects = new Map<ts.Node, Access[]>(), edges = new Map<ts.Node, Set<ts.Node>>();
  const toolNodes = new Map<string, ts.Node>();
  const nodeInfo = new Map<ts.Node, FileInfo>();
  const direct = (call: ts.CallExpression, info: FileInfo, direction: Direction, kinds: string[], detail: string, undetermined = false) => {
    if (!kinds.length) return;
    const access: Access = { ...location(call, info.file, detail), direction, kinds: sorted(kinds), ...(undetermined ? { undetermined } : {}) };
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
      if (b?.alias && (db || fs || b.target === "node:fs" || b.target === "node:fs/promises" || b.target && inScope(b.target))) ambiguous(node, info, `别名调用 ${node.expression.getText(info.ast)}（${b.target}:${b.name}）`);
      else if (db) {
        const arg = node.arguments[1];
        const sql = arg && stringValue(info, arg);
        if (!sql) ambiguous(node, info, `SQL 表名/语句无法静态确定：${node.expression.getText(info.ast)}`);
        else {
          const filled = withParams(info, node, sql.value);
          for (const access of sqlAccesses(sql.value)) {
            const { kinds, undetermined } = kindsOfTable(access.table, filled);
            direct(node, info, access.direction, kinds, `SQL ${access.direction} ${access.table}`, undetermined);
          }
          if (/\b(?:from|join|update|into)\s*(?:["`\[])?<dynamic>/i.test(sql.value)) ambiguous(node, info, "动态 SQL 表名");
        }
      } else if (fs) {
        const paths = [node.arguments[0], ...(["rename", "renameSync", "copyFile", "copyFileSync"].includes(b.name) ? [node.arguments[1]] : [])];
        for (const [index, arg] of paths.entries()) {
          const path = arg && stringValue(info, arg);
          if (!path || path.dynamic) {
            if (knowledgePath(info, arg, path?.value)) ambiguous(node, info, path ? `动态文件路径：${path.value}` : `文件路径无法静态确定：${b.name}`);
            else if (inScope(info.file)) nonKnowledgeFiles++;
            continue;
          }
          const directoryOperation = /^(?:readdir|opendir|mkdir|rmdir|rm)/.test(b.name);
          const matching = files.filter(f => f.regex.test(path.value) || directoryOperation && f.pattern.split("/").some((_, index, segments) => patternRegex(segments.slice(0, index + 1).join("/")).test(path.value)));
          const direction = fsRead.has(b.name) || b.name.startsWith("copyFile") && index === 0 ? "read" : "write";
          direct(node, info, direction, matching.map(f => f.kind), `文件 ${direction} ${path.value}`);
        }
      } else if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        // 目标是字符串常量的按静态 import 处理（绑定在 binding 里解析），只有目标算不出的留歧义。
        if (!importTarget(info, node)) ambiguous(node, info, `动态 import：${node.arguments[0]?.getText(info.ast) ?? "未知目标"}`);
      } else if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "then" && importTarget(info, node.expression.expression)) {
        // import("…").then(回调)：回调参数上的成员和解构在 binding 里解析；回调不是这种形态的留歧义。
        const callback = node.arguments[0] && unwrap(node.arguments[0]);
        const parameter = callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ? callback.parameters[0] : undefined;
        if (!parameter || !thenModule(info, parameter)) ambiguous(node, info, `动态 import（then 链）：${node.expression.expression.getText(info.ast)}`);
      } else {
        const declaration = b?.node ?? (b?.target && exportedDeclaration(infos, b.target, b.name));
        const body = declaration && functionBody(declaration);
        const holder = b?.node && rootDeclaration(b.node);
        if (body && !b?.alias) addEdge(ownerFunction(node), body.parent);
        // 目标在消费者或提供方目录里却找不到函数体（导出的不是函数、解析不了的转出）：留歧义，不静默放过。
        else if (b?.target && inScope(b.target) || ts.isElementAccessExpression(node.expression)) ambiguous(node, info, `未知调用：${node.expression.getText(info.ast)}`);
        // const query = one 等局部别名，以及目标算不出的动态导入的解构绑定。
        else if (holder && ts.isVariableDeclaration(holder) && holder.initializer) {
          const original = binding(info, holder.initializer);
          if (original?.target === "src/core/db.ts" || original?.target && inScope(original.target) || /\bimport\s*\(/.test(holder.initializer.getText(info.ast))) ambiguous(node, info, `别名/动态绑定调用：${node.expression.getText(info.ast)}`);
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
  const fileOf = (node: ts.Node) => nodeInfo.get(node)?.file ?? "";
  const reachable = (start: ts.Node, allow: (node: ts.Node) => boolean = () => true): Access[] => {
    const seen = new Set<ts.Node>(), result: Access[] = [], queue = [start];
    while (queue.length) {
      const node = queue.pop()!;
      if (seen.has(node) || node !== start && !allow(node)) continue;
      seen.add(node);
      result.push(...(effects.get(node) ?? []));
      queue.push(...(edges.get(node) ?? []));
    }
    return result;
  };
  /**
   * 工具 handler 能走到的读写。内核里没有种类声明的目录（身份、空间、运行、渠道）不进：它们读知识表由分层基线管着。
   * 和封装一样不传递：进了某个提供方目录就只算它本目录的种类，不再从那里走出去。
   */
  const toolReach = (start: ts.Node): Access[] => {
    const seen = new Map<ts.Node, Set<string>>(), result: Access[] = [];
    const queue: [ts.Node, string][] = [[start, providerOf(fileOf(start)) ?? ""]];
    while (queue.length) {
      const [node, scope] = queue.pop()!;
      if (seen.get(node)?.has(scope)) continue;
      seen.set(node, new Set([...(seen.get(node) ?? []), scope]));
      const own = scope ? providers.get(scope)! : undefined;
      for (const access of effects.get(node) ?? []) {
        const kinds = own ? access.kinds.filter(kind => own.has(kind)) : access.kinds;
        if (kinds.length) result.push({ ...access, kinds });
      }
      for (const to of edges.get(node) ?? []) {
        const file = fileOf(to), target = providerOf(file) ?? "";
        if (file.startsWith("src/kernel/") && !target) continue;
        if (!scope || target === scope) queue.push([to, scope || target]);
      }
    }
    return result;
  };
  const declaredTools = new Set(input.kinds.flatMap(k => [...(k.read.tools ?? []), ...k.write.tools]));
  const knowledge = new Set(declaredTools), coreOnlyTools: string[] = [], excludedTools: string[] = [];
  const toolAccesses = new Map([...toolNodes].map(([name, node]) => [name, toolReach(node)]));
  for (const [name, list] of toolAccesses) {
    if (!list.length || declaredTools.has(name)) continue;
    if (Object.hasOwn(excluded, name)) excludedTools.push(name);
    else if (list.every(a => a.kinds.every(k => switchable.get(k) === false))) coreOnlyTools.push(name);
    else knowledge.add(name);
  }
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
        const located = candidates.filter(c => c.declaration.files?.includes(info.file.slice(c.directory.length + 1)));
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
  // 每个消费者里只因宿主统一授出才有的工具。
  const granted = new Map<string, Set<string>>();
  const reports: ConsumerReport[] = input.consumers.map(({ declaration: c, directory }) => {
    const tools = new Set<string>(), own = new Set<string>();
    for (const name of c.roles) {
      const role = roleMap.get(name);
      if (!role) { ambiguities.push({ file: directory, line: 1, detail: `角色工具清单缺失：${name}` }); continue; }
      for (const group of unknownGroups(role.tools)) ambiguities.push({ file: role.file, line: role.line ?? 1, detail: `未知工具分组：${group}` });
      for (const tool of expandTools(role.tools)) tools.add(tool);
      for (const tool of expandTools(role.tools.filter(t => !role.granted?.includes(t)))) own.add(tool);
    }
    const overrides = runTools.get(c.id) ?? [];
    const uncertainTools = overrides.some(o => o.uncertainDeny) ? sorted(tools).filter(tool => !overrides.some(o => o.add.has(tool))) : [];
    for (const override of overrides) for (const tool of override.add) { tools.add(tool); own.add(tool); }
    granted.set(c.id, new Set([...tools].filter(tool => !own.has(tool))));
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
      const evidence = { file: role?.file ?? origin!.file, line: origin && !role ? origin.line : role?.line ?? 1, detail: `工具 ${tool} 映射 ${kind}` };
      // 宿主统一授出的工具：不可关种类不算缺口；可关种类关掉时由有效集合撤工具，单列不要求声明。
      if (granted.get(report.id)?.has(tool)) {
        if (switchable.get(kind) !== false) hostGranted.push({ ...evidence, consumer: report.id, direction, kind, tool });
        continue;
      }
      gaps.push({ category: "declaration", consumer: report.id, direction, kind, tool, ...evidence });
    }
  }
  const assign = (access: Access, node?: ts.Node): string | undefined => {
    let candidates = input.consumers.filter(c => access.file.startsWith(c.directory + "/"));
    const depth = Math.max(...candidates.map(c => c.directory.length));
    candidates = candidates.filter(c => c.directory.length === depth);
    if (candidates.length === 1) return candidates[0].declaration.id;
    const relative = candidates.length ? access.file.slice(candidates[0].directory.length + 1) : "";
    const located = candidates.filter(c => c.declaration.files?.some(file => relative === file));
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
  // 提供方目录里对本目录种类的读写是自己的存储实现；跨到别的种类的才按消费者归属。
  const record = (access: Access, node: ts.Node) => {
    const own = ownKinds(access.file), foreign = access.kinds.filter(kind => !own.has(kind));
    if (!foreign.length) { providerOwn++; return; }
    access.consumer = assign({ ...access, kinds: foreign }, node);
    if (!access.consumer) return;
    const report = byId.get(access.consumer)!;
    if (access.undetermined) subsetUndetermined.push({ file: access.file, line: access.line, detail: `${access.consumer}：${access.detail}` });
    report.inferred[access.direction].push(...foreign);
    for (const kind of foreign) if (!report.declared[access.direction].includes(kind)) gaps.push({ ...access, category: "implementation", consumer: access.consumer, kind });
  };
  for (const [owner, ownAccesses] of effects) {
    const info = nodeInfo.get(owner);
    if (info && inScope(info.file)) for (const access of ownAccesses) record(access, owner);
  }
  // 调用别的提供方导出的函数：只算被调用方本目录种类的读写，不沿它内部的调用传递；
  // 它内部跨种类的读写在它自己的源码行上算。动态和别名已进入歧义，不作为已覆盖。
  for (const info of infos.values()) if (inScope(info.file)) ts.forEachChild(info.ast, function visit(node) {
    if (ts.isCallExpression(node)) {
      const b = binding(info, node.expression);
      const resolved = b?.target && !b.alias ? exportedDeclaration(infos, b.target, b.name) : undefined;
      const callee = resolved && providerOf(fileOf(resolved));
      const declaration = callee && callee !== providerOf(info.file) ? resolved : undefined;
      const body = declaration && functionBody(declaration);
      if (body) for (const direction of ["read", "write"] as const) {
        const own = providers.get(callee!)!;
        const kinds = sorted(reachable(body.parent, inner => fileOf(inner).startsWith(callee + "/")).filter(a => a.direction === direction).flatMap(a => a.kinds).filter(kind => own.has(kind)));
        if (kinds.length) {
          const access: Access = { ...location(node, info.file, `封装 ${direction} ${b!.target}:${b!.name}`), direction, kinds };
          accesses.push(access);
          record(access, node);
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
  return { tools, unmapped, consumers: reports, accesses, gaps: uniqueEvidence(gaps),
    ambiguities: uniqueEvidence(ambiguities.filter(a => inScope(a.file) || a.detail.startsWith("角色") || a.detail.startsWith("未知工具"))),
    subsetUndetermined: uniqueEvidence(subsetUndetermined), hostGranted: uniqueEvidence(hostGranted),
    coreOnlyTools: sorted(coreOnlyTools), excludedTools: sorted(excludedTools), nonKnowledgeFiles, providerOwn };
}
/** SQL 里的 `?` / `?N` 换成静态的参数值，只用来匹配子类的 where。 */
function withParams(info: FileInfo, call: ts.CallExpression, sql: string): string {
  const args = call.arguments.slice(2).map(arg => ts.isSpreadElement(arg) ? undefined : stringValue(info, arg));
  let index = 0;
  return sql.replace(/\?(\d*)/g, (all, n: string) => {
    const value = args[n ? Number(n) - 1 : index++];
    return value && !value.dynamic ? `'${value.value.replace(/'/g, "''")}'` : all;
  });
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

/** 提供方目录：内核里按声明文件所在目录，context / loops 按模块目录（声明放在子目录里也一样）。 */
export const providerDirectory = (file: string) => file.startsWith("src/kernel/") ? posix.dirname(file) : file.split("/").slice(0, 3).join("/");
export async function repositoryInput(directory = root): Promise<Input> {
  runModuleSync(moduleList, moduleList);
  const paths = execFileSync("git", ["ls-files", "--", "src"], { cwd: directory, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }).split(/\r?\n/).filter(file => file.endsWith(".ts"));
  const sources = paths.map(file => ({ file, text: readFileSync(join(directory, file), "utf8") }));
  const kinds: Kind[] = [], consumers: Consumer[] = [];
  for (const { file, text } of sources) {
    if (!/(?:^|\/)(?:context|consumers|declarations)\.ts$/.test(file)) continue;
    // 只导入已知为常量声明的文件，绝不导入 tools/context 等运行实现。
    if (!/export const (?:contextDeclarations|consumers)\s*:/.test(text)) continue;
    const exports = await import(pathToFileURL(join(directory, file)).href) as { contextDeclarations?: ContextDeclaration[]; consumers?: ConsumerDeclaration[] };
    kinds.push(...(exports.contextDeclarations ?? []).map(kind => ({ ...kind, directory: providerDirectory(file) })));
    for (const declaration of exports.consumers ?? []) consumers.push({ declaration, directory: file.split("/").slice(0, 3).join("/") });
  }
  const roles = roleNames.map(name => {
    const absolute = fileURLToPath(roleFile(name));
    const raw = readFileSync(absolute, "utf8").replace(/\r\n/g, "\n");
    const match = /^---\n([\s\S]*?)\n---\n/.exec(raw);
    const meta = (match ? YAML.parse(match[1]) : {}) as { tools?: string[] };
    // 与 prepareRun 一样补宿主统一授出的工具；CORE_TOOLS 只影响直接展示，不向角色授出全部工具。
    const granted = [...(GUEST_ROLES.includes(name) ? [] : HOST_GRANTED_TOOLS.nonGuest), ...(name === "assistant" ? HOST_GRANTED_TOOLS.assistant : [])];
    return { name, file: normalized(absolute).slice(normalized(directory).length + 1), tools: [...(meta.tools ?? []), ...granted], granted,
      line: raw.split("\n").findIndex(line => /^tools:/.test(line)) + 1 };
  });
  return { kinds, consumers, roles, sources };
}
/** 歧义按类型计数：类型取说明的开头。 */
export function ambiguityType(detail: string): string {
  for (const [type, pattern] of [["消费者归属", /^消费者归属无法确定/], ["动态 import", /^动态 import/], ["别名", /^别名/], ["未知调用", /^未知调用/],
    ["SQL 算不出", /^(?:SQL 表名|动态 SQL)/], ["文件路径", /^(?:动态文件路径|文件路径无法)/], ["运行工具配置", /运行工具配置/], ["角色工具", /^(?:角色|未知工具)/]] as const)
    if (pattern.test(detail)) return type;
  return "其他";
}
const countBy = <T>(items: T[], key: (item: T) => string) => Object.fromEntries(Object.entries(items.reduce<Record<string, number>>((all, item) => {
  all[key(item)] = (all[key(item)] ?? 0) + 1;
  return all;
}, {})).sort(([a], [b]) => byCode(a, b)));
export function summary(inventory: Inventory) {
  const knowledge = inventory.tools.filter(t => t.knowledge);
  return { tools: inventory.tools.length, knowledgeTools: knowledge.length, mapped: knowledge.length - inventory.unmapped.length,
    unmapped: inventory.unmapped.length, consumers: inventory.consumers.length,
    differingConsumers: inventory.consumers.filter(c => c.missing.read.length || c.missing.write.length).length,
    ambiguities: inventory.ambiguities.length, declarationGaps: inventory.gaps.filter(g => g.category === "declaration").length,
    implementationGaps: inventory.gaps.filter(g => g.category === "implementation").length,
    subsetUndetermined: inventory.subsetUndetermined.length, nonKnowledgeFiles: inventory.nonKnowledgeFiles, providerOwn: inventory.providerOwn,
    hostGrantedOptional: inventory.hostGranted.length, coreOnlyTools: inventory.coreOnlyTools.length, excludedTools: inventory.excludedTools.length,
    ambiguityTypes: countBy(inventory.ambiguities, a => ambiguityType(a.detail)) };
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
    "## 只碰核心种类的工具（只读写不可关种类，不要求映射）", inventory.coreOnlyTools.join(", ") || "无",
    "## 排除表（不是知识工具）", Object.entries(NOT_KNOWLEDGE_TOOLS).map(([tool, reason]) => `- ${tool}：${reason}${inventory.excludedTools.includes(tool) ? "" : "（这次没被判成知识工具，可以删）"}`).join("\n") || "无",
    "## 宿主授出的可选读写（映射到可关种类，关种类时由有效集合撤工具）", evidence(inventory.hostGranted.map(g => ({ ...g, detail: `${g.consumer} ${g.direction} ${g.kind}：${g.detail}` }))),
    "## 子类没判定（访问共用表、没匹配上子类的 where，只算父种类；按消费者）", Object.entries(countBy(inventory.subsetUndetermined, e => e.detail.split("：")[0])).map(([id, n]) => `- ${id}：${n}`).join("\n") || "无",
    evidence(inventory.subsetUndetermined),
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
