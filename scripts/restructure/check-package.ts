// pnpm run build && npm pack --dry-run --json | node scripts/restructure/check-package.ts
// Check npm's file list. A file left in dist/ from an earlier build is not proof that it ships.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import YAML from "yaml";

type Package = { name: string; files: { path: string }[] };
// npm 11 prints an array, npm 12 an object keyed by package name.
export function checkPackage(report: Package[] | Record<string, Package>, name: string, tracked: string[]) {
  const pkg = Object.values<Package>(report).find(entry => entry.name === name);
  assert(pkg, `打包清单里没有 ${name}`);
  const packed = new Set(pkg.files.map(f => f.path));
  const required = new Set([
    "dist/src/kernel/db/baseline.sql", "dist/drivers/postgres/baseline-check.json",
    "dist/packages/plugin-sdk/telemetry.js", "dist/packages/plugin-sdk/otlp.js",
    "web/dist/index.html", "web/dist/plugins/_sdk/omem.js", "web/dist/plugins/_sdk/omem.css",
    "dist/schema/mysql/columns.json", "dist/schema/postgres/columns.json", "schema/postgres/baseline.sql",
    "drivers/mysql/package.json", "drivers/mysql/package-lock.json", "schema/mysql/baseline.sql", "schema/mysql/compat.sql", "schema/mysql/triggers.sql",
    "drivers/postgres/package.json", "drivers/postgres/package-lock.json", "scripts/startlux/pyproject.toml",
  ]);
  for (const file of tracked) {
    if (/^schema\/(?:postgres|mysql)\/.+\.sql$/.test(file)) required.add(file);
    if (/^src\/.+\.ts$/.test(file) && !/\.(?:test|d)\.ts$/.test(file)) required.add("dist/" + file.slice(0, -3) + ".js");
    if (/^src\/.+\/(?:roles|answer\/builtin\/(?:audiences|templates))\/[^/]+\.md$/.test(file)) required.add("dist/" + file);
    if (/^src\/.+\/outline\/templates\/.+\.md$/.test(file)) required.add("dist/" + file);
    if (/^plugins\/[^/]+\/server\.ts$/.test(file)) required.add("dist/" + posix.dirname(file) + "/server.js");
    const page = /^plugins\/([^/]+)\/web\/index\.html$/.exec(file);
    if (page) required.add(`web/dist/plugins/${page[1]}/index.html`);
    if (!/^(?:plugins\/[^/]+|src\/.+\/plugin)\/plugin\.yaml$/.test(file)) continue;
    const manifest = YAML.parse(readFileSync(file, "utf8"));
    const dir = (file.startsWith("src/") ? "dist/" : "") + posix.dirname(file);
    required.add(dir + "/plugin.yaml");
    for (const name of manifest.agents ?? []) required.add(`${dir}/agents/${name}.md`);
    for (const name of manifest.skills ?? []) required.add(`${dir}/skills/${name}/SKILL.md`);
    for (const name of manifest.rules ?? []) required.add(`${dir}/rules/${name}.yaml`);
    for (const name of manifest.flows ?? []) required.add(`${dir}/flows/${name}.yaml`);
  }

  const missing = [...required].filter(file => !packed.has(file));
  assert(!missing.length, `发布包缺少文件\n${missing.join("\n")}`);
  return required.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const report = JSON.parse(readFileSync(0, "utf8").trim());
  const name = JSON.parse(readFileSync("package.json", "utf8")).name;
  const tracked = execFileSync("git", ["ls-files", "-z", "src", "plugins", "schema"], { encoding: "utf8", maxBuffer: 8 << 20 }).split("\0");
  const count = checkPackage(report, name, tracked);
  console.log(`已核对发布包的 ${count} 个文件，包含数据库脚本、运行资源、网页、模块角色和插件。`);
}
