// Size and hard-wiring inventory (docs/v2/restructure.md §9, §11): crowded directories, long files,
// references to the OWNER constant, and files outside the channel adapters that import one of them.
// The layer map and dependency direction live in scripts/structure-layers.ts.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

export const DIR_LIMIT = 25;
export const FILE_LIMIT = 800;
const OWNER_ALLOW = new Set(["src/core/users.ts"]);
const CODE_DIRS = ["src", "web/src", "test", "plugins", "packages", "chrome/src", "vscode/src"];
const DOC_DIRS = ["roles", "docs/v2", "skills/omem/references"];

type Counts = Record<string, number>;

export interface StructureBaseline {
  dirLimit: number;
  fileLimit: number;
  dirs: Counts;
  files: Counts;
  owner: { total: number; outsideIdentity: number; files: number };
  channelImports: string[];
  channelSql: string[];
  channelConfig: string[];
  channelUserWrites: Counts;
}

export interface StructureInventory {
  dirs: Counts;
  files: Counts;
  owner: StructureBaseline["owner"] & { byDir: Counts };
  channelImports: string[];
  channelSql: string[];
  channelConfig: string[];
  channelUserWrites: Counts;
  channelSymbols: Record<string, ChannelSymbols[]>;
}

export interface ChannelSymbols {
  target: string;
  symbols: string[];
  static: boolean;
  dynamic: boolean;
}

function moduleSpecifier(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return node.arguments[0];
}

function channelTarget(node: ts.Node, dir: string): string | undefined {
  const specifier = moduleSpecifier(node);
  if (!specifier || !ts.isStringLiteralLike(specifier) || !/^\.\.?\//.test(specifier.text)) return;
  const target = posix.join(dir, specifier.text);
  // Today's flat src/channels/<platform>*.ts, and the target layout src/adapters/channels/<platform>/.
  if (target.startsWith("src/adapters/channels/") || (target.startsWith("src/channels/") && /^(lark|telegram|onebot)/.test(posix.basename(target)))) return target;
}

function member(node: ts.Node): { receiver: ts.Expression; name: string } | undefined {
  if (ts.isPropertyAccessExpression(node)) return { receiver: node.expression, name: node.name.text };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return { receiver: node.expression, name: node.argumentExpression.text };
}

// Resolve module objects lexically, so an unrelated parameter named m does not add symbols.
function moduleMembers(source: ts.SourceFile): Map<ts.Identifier, string[]> {
  const scopes = new Map<ts.Node, Map<string, ts.Identifier>>();
  const accesses: ts.Node[] = [];
  function scopeOf(node: ts.Node, functionOnly = false): ts.Node {
    let at = node.parent;
    while (!ts.isSourceFile(at) && !ts.isFunctionLike(at) && (functionOnly || !ts.isBlock(at) && !ts.isCatchClause(at) && !ts.isForStatement(at) && !ts.isForOfStatement(at) && !ts.isForInStatement(at))) at = at.parent;
    return at;
  }
  function bind(name: ts.BindingName, scope: ts.Node) {
    if (ts.isIdentifier(name)) {
      if (!scopes.has(scope)) scopes.set(scope, new Map());
      scopes.get(scope)!.set(name.text, name);
    } else for (const element of name.elements) if (ts.isBindingElement(element)) bind(element.name, scope);
  }
  ts.forEachChild(source, function visit(node) {
    if (ts.isVariableDeclaration(node)) {
      const functionOnly = ts.isVariableDeclarationList(node.parent) && !(node.parent.flags & ts.NodeFlags.BlockScoped);
      bind(node.name, scopeOf(node, functionOnly));
    } else if (ts.isParameter(node)) bind(node.name, node.parent);
    else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) bind(node.name, scopeOf(node));
    else if (ts.isImportClause(node) && node.name) bind(node.name, source);
    else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) bind(node.name, source);
    if (member(node)) accesses.push(node);
    ts.forEachChild(node, visit);
  });
  const result = new Map<ts.Identifier, string[]>();
  for (const node of accesses) {
    const { receiver, name } = member(node)!;
    if (!ts.isIdentifier(receiver)) continue;
    for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
      const declaration = scopes.get(at)?.get(receiver.text);
      if (!declaration) continue;
      const names = result.get(declaration) ?? [];
      names.push(name);
      result.set(declaration, names);
      break;
    }
  }
  return result;
}

function bindingSymbols(name: ts.BindingName, members: Map<ts.Identifier, string[]>): string[] {
  if (ts.isIdentifier(name)) return members.get(name) ?? [];
  if (ts.isArrayBindingPattern(name)) return [];
  return name.elements.flatMap(element => {
    if (element.dotDotDotToken) return ["整个模块"];
    const key = element.propertyName ?? element.name;
    return ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? [key.text] : ["整个模块"];
  });
}

function importedSymbols(node: ts.Node, members: Map<ts.Identifier, string[]>): string[] {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) return ["副作用引入"];
    const symbols: string[] = clause.name ? [clause.isTypeOnly ? "type default" : "default"] : [];
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      symbols.push(...clause.namedBindings.elements.map(e => `${clause.isTypeOnly || e.isTypeOnly ? "type " : ""}${(e.propertyName ?? e.name).text}`));
    } else if (clause.namedBindings) symbols.push(...(members.get(clause.namedBindings.name) ?? ["整个模块"]));
    return symbols;
  }
  if (ts.isExportDeclaration(node)) {
    if (!node.exportClause) return ["再导出 *"];
    if (ts.isNamespaceExport(node.exportClause)) return ["再导出整个模块"];
    return node.exportClause.elements.map(e => `再导出 ${node.isTypeOnly || e.isTypeOnly ? "type " : ""}${(e.propertyName ?? e.name).text}`);
  }
  // Peel wrappers without crossing an arrow function passed to another module.
  let value = node;
  while (ts.isAwaitExpression(value.parent) || ts.isParenthesizedExpression(value.parent) || ts.isAsExpression(value.parent) || ts.isNonNullExpression(value.parent) || ts.isSatisfiesExpression(value.parent)) value = value.parent;
  const parent = value.parent;
  let symbols: string[] = [];
  if (ts.isVariableDeclaration(parent) && parent.initializer === value) symbols = bindingSymbols(parent.name, members);
  else if (member(parent)?.receiver === value) {
    const access = member(parent)!;
    if (access.name === "then" && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
      const callback = parent.parent.arguments[0];
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && callback.parameters[0]) symbols = bindingSymbols(callback.parameters[0].name, members);
    } else symbols = [access.name];
  }
  return symbols.length ? symbols : ["整个模块"];
}

function sqlLiteral(node: ts.Node): string | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span => " ${…} " + span.literal.text).join("");
}

function usesChannelTable(node: ts.Node): boolean {
  const text = sqlLiteral(node);
  if (!text) return false;
  // SQL data and comments are opaque; keep quoted table identifiers visible.
  const sql = text.replace(/--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g, " ");
  return /\b(?:from|join|into|update)\s+["`\[]?lark_\w+\b/i.test(sql);
}

function usesChannelConfig(node: ts.Node): boolean {
  const access = member(node);
  if (access?.name !== "lark") return false;
  return ts.isIdentifier(access.receiver) && access.receiver.text === "config" || member(access.receiver)?.name === "config";
}

function userWriteCommands(node: ts.Node): string[] {
  const text = sqlLiteral(node);
  if (text === "+chat-create" || text === "+messages-send") return [text];
  // Command strings, not explanatory prose containing a command example.
  if (text && /^\s*(?:lark-cli\s+)?im\s+\+/.test(text)) return text.match(/\+(?:chat-create|messages-send)\b/g) ?? [];
  return [];
}

function increment(counts: Counts, key: string, amount = 1) {
  counts[key] = (counts[key] ?? 0) + amount;
}

export function collectStructure(root = process.cwd(), files?: string[]): StructureInventory {
  const paths = files ?? execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter(Boolean);
  const inventory: StructureInventory = { dirs: {}, files: {}, owner: { total: 0, outsideIdentity: 0, files: 0, byDir: {} }, channelImports: [], channelSql: [], channelConfig: [], channelUserWrites: {}, channelSymbols: {} };
  for (const file of [...new Set(paths)].sort()) {
    const code = /\.(ts|vue|mjs)$/.test(file) && !file.endsWith(".d.ts") && CODE_DIRS.some(dir => file.startsWith(dir + "/"));
    const doc = file.endsWith(".md") && (DOC_DIRS.some(dir => file.startsWith(dir + "/")) || /^src\/(?:[^/]+\/)*roles\/[^/]+\.md$/.test(file));
    const source = file.startsWith("src/") && file.endsWith(".ts");
    if (!code && !doc && !source) continue;
    const path = join(root, file);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;

    const dir = posix.dirname(file);
    if (code || doc) increment(inventory.dirs, dir);
    if (!code && !source) continue;
    const text = readFileSync(path, "utf8");
    if (code) {
      // A final newline terminates the last line; it does not add another one.
      inventory.files[file] = text.split("\n").length - Number(text.length === 0 || text.endsWith("\n"));
    }
    if (!source) continue;

    let ownerCount = 0;
    let hasChannelImport = false;
    let hasChannelSql = false;
    let hasChannelConfig = false;
    const symbols = new Map<string, ChannelSymbols>();
    const countOwner = !OWNER_ALLOW.has(file);
    const checkChannel = !file.startsWith("src/channels/") && !file.startsWith("src/adapters/channels/");
    const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const members = checkChannel ? moduleMembers(sourceFile) : new Map<ts.Identifier, string[]>();
    ts.forEachChild(sourceFile, function visit(node) {
      // Uses, not the import that brings the name in: splitting a file must not change the count.
      if (countOwner && ts.isIdentifier(node) && node.text === "OWNER" && !ts.isImportSpecifier(node.parent)) ownerCount++;
      if (checkChannel) {
        const target = channelTarget(node, dir);
        if (target) {
          hasChannelImport = true;
          const entry = symbols.get(target) ?? { target, symbols: [], static: false, dynamic: false };
          entry.symbols.push(...importedSymbols(node, members));
          if (ts.isCallExpression(node)) entry.dynamic = true;
          else entry.static = true;
          symbols.set(target, entry);
        }
        if (!hasChannelSql && usesChannelTable(node)) hasChannelSql = true;
        if (!hasChannelConfig && usesChannelConfig(node)) hasChannelConfig = true;
      }
      if (!file.startsWith("src/adapters/channels/lark/")) {
        for (const command of userWriteCommands(node)) increment(inventory.channelUserWrites, `${file}：${command}`);
      }
      ts.forEachChild(node, visit);
    });
    if (ownerCount > 0) {
      inventory.owner.total += ownerCount;
      if (!file.startsWith("src/kernel/identity/")) inventory.owner.outsideIdentity += ownerCount;
      inventory.owner.files++;
      increment(inventory.owner.byDir, dir.split("/").slice(0, 2).join("/"), ownerCount);
    }
    if (hasChannelImport) inventory.channelImports.push(file);
    if (hasChannelSql) inventory.channelSql.push(file);
    if (hasChannelConfig) inventory.channelConfig.push(file);
    if (hasChannelImport) inventory.channelSymbols[file] = [...symbols.values()].sort((a, b) => a.target < b.target ? -1 : a.target > b.target ? 1 : 0).map(entry => ({ ...entry, symbols: [...new Set(entry.symbols)].sort() }));
  }
  return inventory;
}

function overLimit(counts: Counts, limit: number): Counts {
  return Object.fromEntries(Object.keys(counts).sort().filter(path => counts[path] > limit).map(path => [path, counts[path]]));
}

export function createStructureBaseline(inventory: StructureInventory): StructureBaseline {
  return {
    dirLimit: DIR_LIMIT,
    fileLimit: FILE_LIMIT,
    dirs: overLimit(inventory.dirs, DIR_LIMIT),
    files: overLimit(inventory.files, FILE_LIMIT),
    owner: { total: inventory.owner.total, outsideIdentity: inventory.owner.outsideIdentity, files: inventory.owner.files },
    channelImports: [...inventory.channelImports].sort(),
    channelSql: [...inventory.channelSql].sort(),
    channelConfig: [...inventory.channelConfig].sort(),
    channelUserWrites: Object.fromEntries(Object.entries(inventory.channelUserWrites).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
  };
}

export function compareStructure(inventory: StructureInventory, baseline: StructureBaseline): { errors: string[]; decreases: string[] } {
  const errors: string[] = [];
  const decreases: string[] = [];
  function compareSizes(current: Counts, before: Counts, limit: number, measure: string, unit: string, advice: string) {
    for (const path of [...new Set([...Object.keys(current), ...Object.keys(before)])].sort()) {
      const count = current[path] ?? 0;
      const old = before[path];
      if (count > (old ?? limit)) {
        const threshold = old === undefined ? `上限 ${limit}` : `基线 ${old}${unit}，上限 ${limit}`;
        errors.push(`${path} ${measure} ${count} ${unit}，${threshold}：${advice}`);
      } else if (old !== undefined && count < old) {
        decreases.push(`${path} 从基线 ${old} ${unit}降到 ${count} ${unit}，可更新基线`);
      }
    }
  }
  compareSizes(inventory.dirs, baseline.dirs, baseline.dirLimit, "直接放了", "个文件", "新文件放进按职责命名的子目录");
  compareSizes(inventory.files, baseline.files, baseline.fileLimit, "有", "行", "拆开，或把新内容放到单独的文件");

  const total = inventory.owner.total;
  const oldTotal = baseline.owner.total;
  if (total > oldTotal) {
    errors.push(`src/ 的 OWNER 引用从基线 ${oldTotal} 次增到 ${total} 次：新代码不要再写死本人：为谁做、用谁的账号、谁能决定见 docs/v2/restructure.md 第 6 节`);
  } else if (total < oldTotal) {
    decreases.push(`src/ 的 OWNER 引用从基线 ${oldTotal} 次降到 ${total} 次，可更新基线`);
  }

  // Removing a check inside the identity module cannot pay for a new one outside it.
  const outside = inventory.owner.outsideIdentity, oldOutside = baseline.owner.outsideIdentity;
  if (outside > oldOutside && total <= oldTotal) {
    errors.push(`src/kernel/identity/ 之外的 OWNER 引用从基线 ${oldOutside} 次增到 ${outside} 次，请按资源或运行确定账号`);
  } else if (outside < oldOutside && total >= oldTotal) {
    decreases.push(`src/kernel/identity/ 之外的 OWNER 引用从基线 ${oldOutside} 次降到 ${outside} 次，可更新基线`);
  }

  const oldImports = new Set(baseline.channelImports);
  const newImports = new Set(inventory.channelImports);
  for (const file of newImports) {
    if (!oldImports.has(file)) errors.push(`${file} 新增渠道引入（现有 ${newImports.size} 个文件直接引入）：渠道之外不要直接引入某一家渠道的实现`);
  }
  for (const file of oldImports) {
    if (!newImports.has(file)) decreases.push(`${file} 已移除渠道引入（现有 ${newImports.size} 个文件直接引入），可更新基线`);
  }
  for (const [key, label, advice] of [
    ["channelSql", "渠道 SQL", "渠道之外不要直接读写 lark_* 表"],
    ["channelConfig", "渠道配置读取", "渠道之外不要直接读取 config.lark"],
  ] as const) {
    const before = new Set(baseline[key]);
    const current = new Set(inventory[key]);
    for (const file of current) if (!before.has(file)) errors.push(`${file} 新增${label}（现有 ${current.size} 个文件）：${advice}`);
    for (const file of before) if (!current.has(file)) decreases.push(`${file} 已移除${label}（现有 ${current.size} 个文件），可更新基线`);
  }
  for (const key of [...new Set([...Object.keys(baseline.channelUserWrites), ...Object.keys(inventory.channelUserWrites)])].sort()) {
    const count = inventory.channelUserWrites[key] ?? 0;
    const old = baseline.channelUserWrites[key] ?? 0;
    if (count > old) errors.push(`${key} 新增 lark-cli 写命令字面量（基线 ${old} 处，现有 ${count} 处）：写命令只能放在 src/adapters/channels/lark/ 下`);
    else if (count < old) decreases.push(`${key} 已移除 lark-cli 写命令字面量（基线 ${old} 处，现有 ${count} 处），可更新基线`);
  }
  return { errors, decreases };
}

export function renderChannelSymbols(inventory: StructureInventory): string {
  return Object.keys(inventory.channelSymbols).sort().map(file => {
    const modules = inventory.channelSymbols[file].map(entry => {
      const target = entry.target.startsWith("src/adapters/channels/") ? posix.relative("src/adapters/channels/lark", entry.target) : posix.relative("src/channels", entry.target);
      const kind = entry.dynamic ? entry.static ? "（含动态）" : "（动态）" : "";
      return `\`${target}\`${kind}：${entry.symbols.join("、")}`;
    });
    return `- \`${file}\`：${modules.join("；")}`;
  }).join("\n");
}

export function renderReport(inventory: StructureInventory): string {
  const dirs = overLimit(inventory.dirs, DIR_LIMIT);
  const files = overLimit(inventory.files, FILE_LIMIT);
  const channels: Counts = {};
  for (const file of inventory.channelImports) increment(channels, posix.dirname(file));
  const ranked = (counts: Counts, unit: string, limit = Infinity) => {
    const entries = Object.keys(counts).sort().sort((a, b) => counts[b] - counts[a]).slice(0, limit);
    return entries.length ? entries.map(path => `- \`${path}\`：${counts[path]} ${unit}`).join("\n") : "无";
  };
  return [
    "# 结构清单",
    `## 超限目录（共 ${Object.keys(dirs).length} 个；上限 ${DIR_LIMIT}）\n\n${ranked(dirs, "个文件", 20)}`,
    `## 超限文件（共 ${Object.keys(files).length} 个；上限 ${FILE_LIMIT} 行）\n\n${ranked(files, "行", 30)}`,
    `## OWNER 引用（${inventory.owner.total} 次，涉及 ${inventory.owner.files} 个文件，其中身份模块外 ${inventory.owner.outsideIdentity} 次）\n\n${ranked(inventory.owner.byDir, "次")}`,
    `## 渠道引入（${inventory.channelImports.length} 个文件）\n\n${ranked(channels, "个文件")}`,
    `## 渠道 SQL（${inventory.channelSql.length} 个文件）\n\n${inventory.channelSql.map(file => `- \`${file}\``).join("\n") || "无"}`,
    `## 渠道配置读取（${inventory.channelConfig.length} 个文件）\n\n${inventory.channelConfig.map(file => `- \`${file}\``).join("\n") || "无"}`,
    `## lark-cli 写命令字面量（${Object.values(inventory.channelUserWrites).reduce((a, b) => a + b, 0)} 处）\n\n${ranked(inventory.channelUserWrites, "处")}`,
    `## 渠道引入符号（${inventory.channelImports.length} 个文件）\n\n${renderChannelSymbols(inventory) || "无"}`,
  ].join("\n\n");
}

function main(args: string[]) {
  if (args.length > 1 || (args[0] !== undefined && !["--update-baseline", "--report", "--channel-symbols"].includes(args[0]))) {
    console.error("用法：node scripts/structure-inventory.ts [--update-baseline | --report | --channel-symbols]");
    process.exitCode = 1;
    return;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const inventory = collectStructure(root);
  const baselinePath = join(root, "scripts/structure-baseline.json");
  if (args[0] === "--update-baseline") {
    writeFileSync(baselinePath, JSON.stringify(createStructureBaseline(inventory), null, 2) + "\n");
    console.log("已更新 scripts/structure-baseline.json");
  } else if (args[0] === "--report") {
    console.log(renderReport(inventory));
  } else if (args[0] === "--channel-symbols") {
    console.log(renderChannelSymbols(inventory));
  } else {
    const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as StructureBaseline;
    const { errors, decreases } = compareStructure(inventory, baseline);
    for (const note of decreases) console.warn(note);
    for (const error of errors) console.error(error);
    if (errors.length) process.exitCode = 1;
    console.log(`结构清单：${errors.length} 条超出基线，${decreases.length} 条可下调基线`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
