import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join, sep } from "node:path";
import { promisify } from "node:util";
import type { App } from "../../../core/app.ts";
import { all, setKv } from "../../../core/db.ts";
import { json, now, sha256 } from "../../../core/util.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import { executable, toolsDir } from "./storage.ts";
import { pluginLocation, installFromPlugin } from "./providers.ts";
import { authorize } from "./approvals.ts";
import type { Work } from "./discovery.ts";
import { environmentIssue, EnvironmentBlocked } from "./issues.ts";
import type { Plan } from "./project.ts";
import { lockId, matchesVersion, needSchema, programOf, specOf, sdkNames, numericVersion, type Need, type SdkName } from "./recipe.ts";

export type Managed = { need: Need; root: string; bin: string; version: string };
const exec = promisify(execFile);

/** Resolve installers only from the service's absolute search path, in a neutral directory outside all worktrees. */
async function invoke(program: "osdk" | "npm", args: string[], cwd: string, timeout: number) {
  const path = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  const name = process.platform === "win32" ? program + (program === "npm" ? ".cmd" : ".exe") : program;
  const file = path.map(p => join(p, name)).find(p => existsSync(p));
  if (!file) throw new Error(`spawn ${program} ENOENT`);
  // Only the installer's own trusted account configuration and transport settings. No project config, agent token or script environment.
  const env: NodeJS.ProcessEnv = { PATH: path.join(delimiter), CI: "1", GIT_TERMINAL_PROMPT: "0", npm_config_ignore_scripts: "true" };
  for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "TMPDIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME",
    "OSDK_DATA_DIR", "OSDK_CONFIG_DIR", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return exec(file, args, { cwd, env, encoding: "utf8", windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024 });
}

async function neutral<T>(fn: (dir: string) => Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), "omem-tool-"));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
export const sdkBinaries: Partial<Record<SdkName, string[]>> = {
  go: ["gofmt"], node: ["npm", "npx", "corepack"], python: ["python", "pip", "pip3"],
  java: ["javac", "jar", "javadoc"], rust: ["cargo", "rustfmt", "rustdoc"], pnpm: ["pnpx"],
};

async function sdkLocation(need: Extract<Need, { kind: "sdk" }>): Promise<Managed | undefined> {
  try {
    const report = await neutral(dir => invoke("osdk", ["where", specOf(need)], dir, 12_000));
    const path = report.stdout.trim();
    if (!isAbsolute(path) || /[\r\n\0]/.test(path)) return;
    const root = realpathSync(path);
    const version = basename(root).match(/(?:^|[^\d])(\d+(?:\.\d+){0,3})/)?.[1] ?? "";
    const bin = [join(root, "bin"), root].find(d => executable(join(d, programOf(need) + (process.platform === "win32" ? ".exe" : "")), root));
    if (bin && root !== sep && matchesVersion(version, need)) return { root, bin, version, need };
  } catch { /* A missing managed copy may have a usable system equivalent. */ }
}

function packageLocation(path: string, need: Extract<Need, { kind: "npm" }>): Managed | undefined {
  try {
    const root = realpathSync(path);
    if (root !== path) return;
    const dir = join(root, "node_modules", need.package), bin = join(root, "bin");
    const file = join(dir, "package.json");
    if (realpathSync(file) !== file) return;
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    if (manifest.name !== need.package || typeof manifest.version !== "string" || !matchesVersion(manifest.version, need)) return;
    const entry = join(bin, need.name);
    if (realpathSync(bin) !== bin || !executable(entry, root)) return;
    return { root, bin, version: manifest.version, need };
  } catch { return; }
}
const npmRoot = (app: App, tool: Need) => join(toolsDir(app, "npm"), lockId(tool));

export async function locate(app: App, input: Need): Promise<Managed | undefined> {
  const tool = needSchema.parse(input);
  if (tool.kind === "sdk") return sdkLocation(tool);
  if (tool.kind === "plugin") return pluginLocation(app, tool);
  if (tool.kind === "npm") return packageLocation(npmRoot(app, tool), tool);
}

async function installPackage(app: App, need: Extract<Need, { kind: "npm" }>) {
  const target = npmRoot(app, need);
  const work = mkdtempSync(join(toolsDir(app, "npm"), ".new-"));
  try {
    await neutral(dir => invoke("npm", ["install", "--prefix", work, "--no-package-lock", "--no-save", "--no-audit",
      "--no-fund", "--ignore-scripts", "--bin-links=false", "--", `${need.package}@${need.version}`], dir, 10 * 60_000));
    const folder = join(work, "node_modules", need.package);
    const manifest = join(folder, "package.json");
    if (realpathSync(manifest) !== manifest) throw new Error("工具包清单位置不合法");
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    const rel = typeof pkg.bin === "string" && basename(need.package) === need.name ? pkg.bin : pkg.bin?.[need.name];
    if (typeof rel !== "string" || !/^[a-zA-Z0-9_./-]+$/.test(rel) || rel.split("/").includes("..") || isAbsolute(rel)) throw new Error("软件包未提供申请的命令");
    const script = join(folder, rel);
    if (realpathSync(script) !== script || !lstatSync(script).isFile()) throw new Error("工具入口无效");
    // Expose just the approved command. A transitive package cannot replace node, git or an agent backend on PATH.
    mkdirSync(join(work, "bin"), { mode: 0o755 });
    writeFileSync(join(work, "bin", need.name), `#!/bin/sh\nexec node "$(dirname "$0")/../node_modules/${need.package}/${rel}" "$@"\n`,
      { mode: 0o755, flag: "wx" });
    if (!packageLocation(work, need)) throw new Error("工具名称或版本与安装申请不符");
    try { renameSync(work, target); } catch (error) { if (!packageLocation(target, need)) throw error; }
  } finally { rmSync(work, { recursive: true, force: true }); }
}

const active = new Map<string, Promise<Managed>>();
type Inventory = { tool: Need; version: string; at: string; source: "osdk" | "npm" | "plugin" };
export async function inventory(app: App) {
  return (await all<{ value: string }>(app.db, "select value from kv where key like 'coding.tools.%'"))
    .map(row => json<Inventory | null>(row.value, null)).filter((r): r is Inventory => !!r);
}
export async function recordInstallation(app: App, entry: Managed) {
  const data: Inventory = { tool: entry.need, version: entry.version, at: now(), source: entry.need.kind === "sdk" ? "osdk" : entry.need.kind === "plugin" ? "plugin" : "npm" };
  await setKv(app.db, "coding.tools." + lockId(entry.need), JSON.stringify(data));
}

/** Show installed SDK releases without disclosing unrelated software or paths from the host. */
export async function poolInventory(app: App) {
  type Row = { name: string; version: string; source: Inventory["source"]; available: boolean; spec: string; used?: string };
  const rows = new Map<string, Row>();
  let osdk = true;
  try {
    const output = await neutral(dir => invoke("osdk", ["list"], dir, 8000));
    let name: string | undefined;
    for (const line of output.stdout.split(/\r?\n/)) {
      if (line.endsWith(":")) name = sdkNames.find(n => line === n + ":");
      else if (name && numericVersion.test(line.trim())) {
        const version = line.trim(), spec = `${name}@${version}`;
        rows.set(spec, { name, version, source: "osdk", available: true, spec });
      }
    }
  } catch { osdk = false; }
  for (const item of await inventory(app)) {
    const need = needSchema.safeParse(item.tool);
    if (!need.success) continue;
    const spec = item.source === "osdk" ? `${need.data.name}@${item.version}` : specOf(need.data);
    const available = item.source === "osdk" ? rows.has(spec) : !!await locate(app, need.data);
    rows.set(spec, { name: need.data.name, version: item.version, spec, source: item.source, used: item.at, available });
  }
  return { osdk, tools: [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || b.version.localeCompare(a.version, "en", { numeric: true })) };
}

/** Concurrent jobs may wait for the same bytes. Each still needs its own valid permission. */
export async function install(work: Work, plan: Plan, input: Need) {
  const { app, job, phase, tree, signal } = work;
  const need = needSchema.parse(input);
  if (need.kind === "provided") throw new EnvironmentBlocked(tree.space, phase, {
    reason: "program", tool: need.name, message: `请先在执行环境预装 ${need.name} 或配置提供这个命令的插件。` });
  const setup = plan.setup?.manager === need.name && need.kind !== "sdk" ? plan.setup : undefined;
  const grant = await authorize(work, plan.key, need, setup);
  signal.throwIfAborted();
  const key = sha256(JSON.stringify([app.home, lockId(need)]));
  let pending = active.get(key);
  if (!pending) {
    pending = (async () => {
      const existing = await locate(app, need);
      if (existing) return existing;
      signal.throwIfAborted();
      await audit(app, grant.by, "code.install.run", job.id, { space: tree.space, need, ask: grant.ask });
      work.event("status", { phase: "environment", text: `为 ${tree.space} 安装 ${specOf(need)}` });
      if (need.kind === "plugin") await installFromPlugin(app, need);
      else if (need.kind === "npm") await installPackage(app, need);
      else await neutral(dir => invoke("osdk", ["install", specOf(need)], dir, 15 * 60_000));
      const found = await locate(app, need);
      if (!found) throw new Error("找不到指定版本的工具入口");
      await recordInstallation(app, found);
      return found;
    })().finally(() => active.delete(key));
    active.set(key, pending);
  }
  let ok = false;
  try {
    const installed = await pending;
    signal.throwIfAborted();
    await authorize(work, plan.key, need, setup);
    ok = true;
    return installed;
  } catch (error) {
    if (signal.aborted || error instanceof EnvironmentBlocked) throw error;
    const failure = error as { stderr?: string; message?: string };
    const issue = environmentIssue(failure.stderr ?? failure.message ?? "", 1);
    throw new EnvironmentBlocked(tree.space, phase, issue && issue.reason !== "sdk" ? issue :
      { reason: "install", tool: need.name, message: `${specOf(need)} 未能安装或校验。请核对工具来源、版本和安装器。` });
  } finally {
    await audit(app, grant.by, "code.install.result", job.id, { space: tree.space, need, ok, ask: grant.ask });
  }
}
