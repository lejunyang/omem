import ts from "typescript";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectInventory, type SqlEntry } from "./sql-inventory.ts";
import { readRecording, recordingCoverage, type RecordingCoverage } from "./sql-record-check.ts";

/** Static imports and re-exports only. Type imports do not load a module at runtime. */
export function importedFiles(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const files: string[] = [];
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly || ts.isExportDeclaration(node) && node.isTypeOnly) continue;
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.name &&
      node.importClause.namedBindings && ts.isNamedImports(node.importClause.namedBindings) &&
      node.importClause.namedBindings.elements.length && node.importClause.namedBindings.elements.every(element => element.isTypeOnly)) continue;
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.length && node.exportClause.elements.every(element => element.isTypeOnly)) continue;
    const spec = node.moduleSpecifier;
    if (!spec || !ts.isStringLiteral(spec) || !spec.text.startsWith(".")) continue;
    const target = resolve(dirname(file), spec.text);
    if (existsSync(target) && /\.[cm]?[jt]s$/.test(target)) files.push(target);
  }
  return files;
}

export interface TestReach { file: string; direct: number; reachable: number; modules: string[] }
/** Ranking is a candidate list, not proof that a test executes the imported functions. */
export function rankTests(root: string, points: SqlEntry[]): TestReach[] {
  const edges = new Map<string, string[]>();
  const imports = (file: string) => {
    if (!edges.has(file)) edges.set(file, importedFiles(file));
    return edges.get(file)!;
  };
  const counts = new Map<string, number>();
  for (const point of points) counts.set(resolve(root, point.file), (counts.get(resolve(root, point.file)) ?? 0) + 1);
  const tests = readdirSync(join(root, "test"), { recursive: true, withFileTypes: true });
  return tests.filter(entry => entry.isFile() && entry.name.endsWith(".test.ts")).map(entry => {
    const file = join(entry.parentPath, entry.name), direct = imports(file), reached = new Set<string>();
    const visit = (target: string) => {
      if (reached.has(target)) return;
      reached.add(target);
      for (const next of imports(target)) visit(next);
    };
    direct.forEach(visit);
    return { file: relative(root, file).replaceAll("\\", "/"), direct: direct.reduce((n, f) => n + (counts.get(f) ?? 0), 0),
      reachable: [...reached].reduce((n, f) => n + (counts.get(f) ?? 0), 0),
      modules: [...reached].filter(f => counts.has(f)).map(f => relative(root, f).replaceAll("\\", "/")).sort() };
  }).sort((a, b) => b.direct - a.direct || b.reachable - a.reachable || a.file.localeCompare(b.file));
}

export function initialClass(entry: SqlEntry): string {
  if (entry.origin === "migration" || entry.file === "src/core/db.ts" && entry.function === "openDb") return "历史初始化";
  if (entry.static) return "静态拼接片段";
  if (entry.origin === "forwarded" || entry.sql.trim() === "${…}") return "转发或完整模板待定";
  if (entry.kind === "select") return "读查询";
  if (["insert", "update", "delete"].includes(entry.kind)) return "写入分支";
  return "动态拼接或管理语句";
}

export function coverageSummary(coverage: RecordingCoverage) {
  const covered = coverage.points.filter(point => point.ids.length);
  return { dynamic: coverage.points.length, covered: covered.length,
    percent: Number((100 * covered.length / (coverage.points.length || 1)).toFixed(1)),
    confirmed: covered.filter(point => point.method !== "skeleton").length,
    skeleton: covered.filter(point => point.method === "skeleton").length,
    historical: coverage.historical, sqliteOnly: coverage.sqliteOnly,
    fragments: coverage.fragments.length, fragmentsCovered: coverage.fragments.filter(point => point.ids.length).length,
    additional: coverage.additional.length, fixtures: coverage.fixtures };
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), ".."), args = process.argv.slice(2);
  const inventory = collectInventory(root), at = args.indexOf("--record");
  if (at >= 0 && !args[at + 1]) throw new Error("--record 需要 JSONL 路径");
  const coverage = recordingCoverage(inventory, at >= 0 ? readRecording(args[at + 1]) : []);
  const missing = [...coverage.points, ...coverage.fragments].filter(point => !point.ids.length).map(point => ({ ...point.entry, initial: initialClass(point.entry) }));
  const result = { summary: coverageSummary(coverage), missing,
    ...(args.includes("--plan") ? { tests: rankTests(root, missing) } : {}) };
  const output = args.indexOf("--json");
  if (output >= 0) {
    if (!args[output + 1]) throw new Error("--json 需要输出路径");
    writeFileSync(args[output + 1], JSON.stringify(result, null, 2) + "\n");
  }
  console.log(JSON.stringify(result.summary, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
