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
}

export interface StructureInventory {
  dirs: Counts;
  files: Counts;
  owner: StructureBaseline["owner"] & { byDir: Counts };
  channelImports: string[];
}

function moduleSpecifier(node: ts.Node): ts.Expression | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) return node.arguments[0];
}

function importsChannel(node: ts.Node, dir: string): boolean {
  const specifier = moduleSpecifier(node);
  if (!specifier || !ts.isStringLiteralLike(specifier) || !/^\.\.?\//.test(specifier.text)) return false;
  const target = posix.join(dir, specifier.text);
  // Today's flat src/channels/<platform>*.ts, and the target layout src/adapters/channels/<platform>/.
  return target.startsWith("src/adapters/channels/") || (target.startsWith("src/channels/") && /^(lark|telegram|onebot)/.test(posix.basename(target)));
}

function increment(counts: Counts, key: string, amount = 1) {
  counts[key] = (counts[key] ?? 0) + amount;
}

export function collectStructure(root = process.cwd(), files?: string[]): StructureInventory {
  const paths = files ?? execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter(Boolean);
  const inventory: StructureInventory = { dirs: {}, files: {}, owner: { total: 0, outsideIdentity: 0, files: 0, byDir: {} }, channelImports: [] };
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
    const countOwner = !OWNER_ALLOW.has(file);
    const checkChannel = !file.startsWith("src/channels/") && !file.startsWith("src/adapters/channels/");
    ts.forEachChild(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true), function visit(node) {
      // Uses, not the import that brings the name in: splitting a file must not change the count.
      if (countOwner && ts.isIdentifier(node) && node.text === "OWNER" && !ts.isImportSpecifier(node.parent)) ownerCount++;
      if (checkChannel && !hasChannelImport && importsChannel(node, dir)) hasChannelImport = true;
      ts.forEachChild(node, visit);
    });
    if (ownerCount > 0) {
      inventory.owner.total += ownerCount;
      if (!file.startsWith("src/kernel/identity/")) inventory.owner.outsideIdentity += ownerCount;
      inventory.owner.files++;
      increment(inventory.owner.byDir, dir.split("/").slice(0, 2).join("/"), ownerCount);
    }
    if (hasChannelImport) inventory.channelImports.push(file);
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
  return { errors, decreases };
}

function renderReport(inventory: StructureInventory): string {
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
  ].join("\n\n");
}

function main(args: string[]) {
  if (args.length > 1 || (args[0] !== undefined && !["--update-baseline", "--report"].includes(args[0]))) {
    console.error("用法：node scripts/structure-inventory.ts [--update-baseline | --report]");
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
