// pnpm run build && npm pack --dry-run --json | node scripts/restructure/check-package.ts
// Check npm's file list. A file left in dist/ from an earlier build is not proof that it ships.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import YAML from "yaml";

type Package = { name: string; files: { path: string }[] };
// npm 11 prints an array, npm 12 an object keyed by package name.
const report: Package[] | Record<string, Package> = JSON.parse(readFileSync(0, "utf8").trim());
const name = JSON.parse(readFileSync("package.json", "utf8")).name;
const pkg = Object.values<Package>(report).find(entry => entry.name === name);
assert(pkg, `打包清单里没有 ${name}`);
const packed = new Set(pkg.files.map(f => f.path));
const tracked = execFileSync("git", ["ls-files", "-z", "src", "plugins"], { encoding: "utf8", maxBuffer: 8 << 20 }).split("\0");
const required = new Set([
  "dist/schema/mysql/columns.json", "dist/schema/postgres/columns.json", "schema/postgres/baseline.sql",
  "drivers/mysql/package.json", "drivers/mysql/package-lock.json", "schema/mysql/baseline.sql", "schema/mysql/compat.sql", "schema/mysql/triggers.sql",
  "drivers/postgres/package.json", "drivers/postgres/package-lock.json", "scripts/startlux/pyproject.toml",
]);
for (const file of tracked) {
  if (/^src\/.+\.ts$/.test(file) && !/\.(?:test|d)\.ts$/.test(file)) required.add("dist/" + file.slice(0, -3) + ".js");
  if (/^src\/.+\/(?:roles|answer\/builtin\/(?:audiences|templates))\/[^/]+\.md$/.test(file)) required.add("dist/" + file);
  if (/^src\/.+\/outline\/templates\/.+\.md$/.test(file)) required.add("dist/" + file);
  if (/^plugins\/[^/]+\/server\.ts$/.test(file)) required.add("dist/" + posix.dirname(file) + "/server.js");
  if (!/^(?:plugins\/[^/]+|src\/.+\/plugin)\/plugin\.yaml$/.test(file)) continue;
  const manifest = YAML.parse(readFileSync(file, "utf8"));
  const dir = (file.startsWith("src/") ? "dist/" : "") + posix.dirname(file);
  required.add(dir + "/plugin.yaml");
  for (const name of manifest.agents ?? []) required.add(`${dir}/agents/${name}.md`);
  for (const name of manifest.skills ?? []) required.add(`${dir}/skills/${name}/SKILL.md`);
  for (const name of manifest.rules ?? []) required.add(`${dir}/rules/${name}.yaml`);
  for (const name of manifest.flows ?? []) required.add(`${dir}/flows/${name}.yaml`);
}

assert.deepEqual([...required].filter(file => !packed.has(file)), [], "发布包缺少文件");
console.log(`已核对发布包的 ${required.size} 个文件，包含模块角色、插件清单及其声明的资源。`);
