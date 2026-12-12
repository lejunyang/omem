// node scripts/restructure/move-module.ts memory [--dry]
// On an in-flight branch use --all. Re-running also fixes callers added after a move.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { batches } from "./batches.ts";
import { rebasePath, rewriteImports } from "./rewrite-imports.ts";

type Rule = [string, string];

/** Include completed moves for callers that still import an old path. */
export function expandMoves(files: Set<string>, rules: Rule[]) {
  const moved = new Map<string, string>();
  const destinations = new Set<string>();
  // A directory can move as a unit while some of its files go into subdirectories.
  const specific = new Set(rules.filter(([from]) => !from.endsWith("/")).map(([from]) => from));
  function add(from: string, to: string) {
    if (files.has(from) && files.has(to)) throw new Error(`目标已存在 ${to}，不能搬入 ${from}`);
    if (moved.has(from) || destinations.has(to)) throw new Error(`重复的搬迁路径 ${from} → ${to}`);
    moved.set(from, to);
    destinations.add(to);
  }
  for (const [from, to] of rules) {
    const role = /^roles\/[a-z0-9_-]+\.md$/.test(from) && /^src\/.+\/roles\/[a-z0-9_-]+\.md$/.test(to);
    const doc = [from, to].every(path => /^docs\/v2\/.+\.md$/.test(path));
    const id = /^plugins\/([a-z][a-z0-9-]*)\/$/.exec(from)?.[1];
    const plugin = id && to === `src/loops/${id}/plugin/`;
    if ([from, to].some(path => (!role && !doc && !plugin && !/^(src|test|web\/src|chrome\/src)\//.test(path)) || posix.normalize(path) !== path || path.includes("\\"))
        || from.endsWith("/") !== to.endsWith("/") || to.startsWith(from)) throw new Error(`无效路径 ${from} → ${to}`);
    if (!from.endsWith("/")) {
      if (files.has(from) || files.has(to)) add(from, to);
    } else {
      for (const path of files) if (path.startsWith(from) && !specific.has(path)) add(path, to + path.slice(from.length));
    }
  }
  // An individual file may have joined the module from a different directory.
  for (const [from, to] of rules) {
    if (!to.endsWith("/")) continue;
    for (const path of files) {
      if (!path.startsWith(to) || destinations.has(path)) continue;
      const old = from + path.slice(to.length);
      if (!specific.has(old)) add(old, path);
    }
  }
  return moved;
}

// These inventories and native entry tests use repository paths as data, not imports.
const inventories = new Set([
  "scripts/owner-inventory.ts", "scripts/sql-pg-diff-batches.ts", "scripts/sql-baseline.json",
  "scripts/sql-inventory.ts", "scripts/sql-pg-check.ts", "scripts/sql-pg-known.json",
  "scripts/sql-write-contracts.ts", "scripts/sql-pg-schema.ts", "src/core/sql-record.ts",
  "test/sql-driver.test.ts", "test/sql-driver-dependencies.test.ts", "test/sql-shape.test.ts", "test/sql-pg-check.test.ts",
  "test/sql-pg-diff-write.test.ts", "test/sql-pg-diff.test.ts", "test/sql-pg-round5.test.ts",
  "scripts/structure-baseline.json", "schema/postgres/deferred.json",
  "test/kernel/module-routes.test.ts", "test/omem-cli.test.ts", "test/agent-host.test.ts",
  "test/acp-cleanup.test.ts", "test/incidents.test.ts", "test/plugin-fresh-import.test.ts",
  "test/esm.test.ts", "test/pg-json-indexes.test.ts", "test/sql-source-equivalence.test.ts",
]);
// Keep recognizing an inventory after it has itself moved in an earlier batch.
for (const [from, to] of Object.values(batches).flat()) if (inventories.has(from)) inventories.add(to);

/** Rebase local Markdown links, including links from a moved page to an unmoved file. */
function rewriteLinks(file: string, source: string, moved: Map<string, string>, files: Set<string>) {
  const before = posix.dirname(file), after = posix.dirname(moved.get(file) ?? file);
  return source.replace(/(\]\(\s*<?|^ {0,3}\[[^\]\n]+\]:[ \t]*<?)([^\s)<>?#]+)(?=[?#\s)>]|$)/gm, (all, open, link) => {
    if (/^(?:[a-z][\w+.-]*:|\/)/i.test(link)) return all;
    const path = posix.join(before, link);
    if (!moved.has(path) && (before === after || !files.has(path))) return all;
    const target = moved.get(path) ?? path;
    return posix.join(after, link) === target ? all : open + posix.relative(after, target);
  });
}

function updateFile(file: string, source: string, moved: Map<string, string>) {
  if (inventories.has(file)) {
    source = source.replace(/(["'])(\.\/)?((?:src|test)\/[^"'\r\n]+\.(?:ts|sql))((?::\d+){0,2})\1/g,
      (text, quote, dot, path, at) => moved.has(path) ? quote + (dot ?? "") + moved.get(path) + at + quote : text);
  }
  if (file.endsWith(".json")) return source;
  if (file.endsWith(".vue")) {
    source = source.replace(/(<style\b[^>]*?\s+src\s*=\s*)(["'])([^"']+)\2/g,
      (_, tag, quote, path) => tag + quote + (rebasePath(file, path, moved) ?? path) + quote);
    return source.replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/g,
      (_, open, body, close) => open + rewriteImports(file, body, moved) + close);
  }
  return rewriteImports(file, source, moved);
}

export function moveModule(root: string, rules: Rule[], dry: boolean) {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  const files = new Set(git("ls-files", "-z").split("\0").filter(Boolean));
  const moved = expandMoves(files, rules);
  const moves = [...moved].filter(([from]) => files.has(from));
  for (const [from, to] of moves) {
    if (!existsSync(join(root, from))) throw new Error(`工作树里找不到 ${from}`);
    if (existsSync(join(root, to))) throw new Error(`目标已存在 ${to}`);
  }

  // Compute every edit before the first git mv. No checkout, reset or staging of callers.
  const edits = new Map<string, string>();
  const docs = rules.some(([from]) => from.startsWith("docs/v2/"));
  for (const file of files) {
    const markdown = docs && file.endsWith(".md");
    if (!markdown && !inventories.has(file) && !/\.(?:[cm]?[jt]sx?|vue)$/.test(file)) continue;
    if (file.startsWith("scripts/restructure/") || file.startsWith("test/structure/")) continue;
    const source = readFileSync(join(root, file), "utf8");
    const next = markdown ? rewriteLinks(file, source, moved, files) : updateFile(file, source, moved);
    if (next !== source) edits.set(moved.get(file) ?? file, next);
  }
  if (!dry) {
    for (const [from, to] of moves) {
      mkdirSync(dirname(join(root, to)), { recursive: true });
      git("mv", "--", from, to);
    }
    for (const [path, content] of edits) writeFileSync(join(root, path), content);
  }
  return { moves, edits: [...edits.keys()] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const names = args.filter(arg => arg !== "--dry" && arg !== "--check");
  const name = names[0];
  if (names.length !== 1 || !(name === "--all" || Object.hasOwn(batches, name))) {
    console.error(`用法：node scripts/restructure/move-module.ts <${Object.keys(batches).join("|")}|--all> [--dry|--check]`);
    process.exit(1);
  }
  const dry = args.includes("--dry") || args.includes("--check");
  const result = moveModule(process.cwd(), name === "--all" ? Object.values(batches).flat() : batches[name], dry);
  for (const [from, to] of result.moves) console.log(`${from} → ${to}`);
  if (dry) for (const path of result.edits) console.log(`改路径 ${path}`);
  console.log(`${dry ? "预览" : "完成"}，搬迁 ${result.moves.length} 个文件，改写 ${result.edits.length} 个文件里的路径`);
  if (args.includes("--check") && (result.moves.length || result.edits.length)) process.exitCode = 1;
}
