// node scripts/restructure/run-identity-guard.ts [--update-baseline]
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { collectIdentities } from "./identity-inventory.ts";
import type { RunSite } from "./implicit-identity.ts";

const baseline = new URL("./run-identity-baseline.json", import.meta.url);
type Counts = Record<string, number>;

/** A move can change the file and line. Fixing one caller must not buy an omission in another. */
const keyOf = (r: RunSite) => `${r.userIssue ?? r.source} | ${r.caller ?? "<top>"} | ${r.kind}`;

export function runGuard(sites: RunSite[], allowed: Counts) {
  const counts = new Map<string, number>();
  const errors: string[] = [];
  for (const site of sites) {
    if (site.source === "user" && !site.userIssue) continue;
    const key = keyOf(site);
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const message = site.userIssue === "owner" ? "不能把 userId 写死或回退到本人" : "请在创建运行时写明非空 userId";
    if (n > (allowed[key] ?? 0)) errors.push(`${site.file}:${site.line}:${site.column}  ${key}  ${message}`);
  }
  return { errors, counts: Object.fromEntries([...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) };
}

export function checkRunIdentities(root: string) {
  const { runs, findings } = collectIdentities(root, true);
  if (!runs.length) throw new Error("没有扫描到 createRun 调用，请检查扫描范围");
  const result = runGuard(runs, JSON.parse(readFileSync(baseline, "utf8")) as Counts);
  for (const site of findings) {
    const reason = site.type === "kernel-default" ? "内核函数不能缺省为本人"
      : site.type === "parameter-default" ? "模块函数不能缺省为本人"
      : site.type === "caller-default" ? "不能把调用者回退到本人" : null;
    if (reason) result.errors.push(`${site.file}:${site.line}:${site.column}  ${reason}  ${site.evidence}`);
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--update-baseline"))
    throw new Error("用法为 node scripts/restructure/run-identity-guard.ts [--update-baseline]");
  const { counts, errors } = checkRunIdentities(process.cwd());
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    if (args.length) writeFileSync(baseline, JSON.stringify(counts, null, 2) + "\n");
    console.log(`还剩 ${Object.values(counts).reduce((n, count) => n + count, 0)} 处调用未写明用户，本次没有新增。`);
  }
}
