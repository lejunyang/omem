import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync, mkdirSync, writeFileSync, mkdtempSync, readdirSync, rmSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

export type DriverManifest = { id: string; manifest: string; lock: string };
// Read on first use: the service imports this module at start, and with SQLite selected nothing here may stop it.
function driverManifest(id: string): DriverManifest {
  let files: { manifest: string; lock: string } | undefined;
  function readManifest() {
    if (files) return files;
    const path = "drivers/" + id;
    const root = [new URL("../../../..", import.meta.url), new URL("../../../../..", import.meta.url)]
      .map(url => fileURLToPath(url)).find(dir => existsSync(join(dir, path, "package.json")));
    if (!root) throw new Error(`这份 omem 里没有 ${id === "mysql" ? "MySQL" : "PostgreSQL"} 驱动清单（${path}/package.json）`);
    return files = { manifest: readFileSync(join(root, path, "package.json"), "utf8"), lock: readFileSync(join(root, path, "package-lock.json"), "utf8") };
  }
  return { id, get manifest() { return readManifest().manifest; }, get lock() { return readManifest().lock; } };
}
export const postgresManifest = driverManifest("postgres");
export const mysqlManifest = driverManifest("mysql");
const label = (manifest: DriverManifest) => manifest.id === "mysql" ? "MySQL" : "PostgreSQL";
type Lock = { packages: Record<string, { version?: string; resolved?: string }> };
export function manifestDigest(manifest: DriverManifest) { return createHash("sha256").update(manifest.manifest).update("\0").update(manifest.lock).digest("hex"); }
export function driverDirectory(home: string, env: NodeJS.ProcessEnv = process.env, manifest = postgresManifest) { return env.OMEM_SQL_DRIVER_DIR ? resolve(env.OMEM_SQL_DRIVER_DIR) : join(home, "drivers", manifest.id); }
export type DriverSnapshot = { digest?: string; versions: Record<string, string | undefined> };
export type DriverCheck = { ready: boolean; packages: Array<{ name: string; expected: string; installed?: string }>; problems: string[]; message: string; command: string };
/** Pure, offline comparison. The lock covers direct and transitive packages. */
export function checkDriver(manifest: DriverManifest, snapshot: DriverSnapshot): DriverCheck {
  const lock = JSON.parse(manifest.lock) as Lock;
  const packages = Object.entries(lock.packages).filter(([path]) => path.startsWith("node_modules/")).map(([path, entry]) => ({ name: path.slice(13), expected: entry.version!, installed: snapshot.versions[path.slice(13)] }));
  const problems = packages.filter(p => p.installed !== p.expected).map(p => p.installed ? `${p.name} 版本 ${p.installed}，需要 ${p.expected}` : `缺少 ${p.name}@${p.expected}`);
  if (snapshot.digest !== manifestDigest(manifest)) problems.push("安装标记与这一版的清单/锁不一致");
  const command = "omem setup database --install-driver --check";
  return { ready: !problems.length, packages, problems, command, message: problems.length ? `${problems.join("；")}。运行 ${command}` : `${label(manifest)} 驱动依赖已就绪` };
}
export function inspectDriver(dir: string, manifest = postgresManifest): DriverCheck {
  const versions: DriverSnapshot["versions"] = {};
  const lock = JSON.parse(manifest.lock) as Lock;
  for (const path of Object.keys(lock.packages).filter(p => p.startsWith("node_modules/"))) {
    try { versions[path.slice(13)] = (JSON.parse(readFileSync(join(dir, path, "package.json"), "utf8")) as { version: string }).version; }
    catch { versions[path.slice(13)] = undefined; }
  }
  let digest: string | undefined;
  try { digest = (JSON.parse(readFileSync(join(dir, "installed.json"), "utf8")) as { digest: string }).digest; } catch { /* Not installed. */ }
  return checkDriver(manifest, { digest, versions });
}
export type InstallCommand = { command: string; args: string[]; cwd: string; shell: boolean };
export type Executor = (command: InstallCommand) => { status: number | null; stdout?: string };
const execute: Executor = command => spawnSync(command.command, command.args, { cwd: command.cwd, shell: command.shell, encoding: "utf8", timeout: 5 * 60_000, windowsHide: true, env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^OMEM_|password|secret|token|api_?key/i.test(k))) });
export function installCommand(dir: string, osdk: boolean, platform = process.platform): InstallCommand {
  const args = ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];
  return { command: osdk ? "osdk" : "npm", args: osdk ? ["exec", "--no-deps", "--", "npm", ...args] : args, cwd: dir, shell: platform === "win32" };
}
export function hasOsdk(run: Executor = execute) { return run({ command: "osdk", args: ["--version"], cwd: process.cwd(), shell: process.platform === "win32" }).status === 0; }
/** Display the package manager's selected source without exposing URL credentials. */
export function installSource(dir: string, osdk = hasOsdk(), run: Executor = execute): string {
  const command = installCommand(dir, osdk);
  const result = run({ ...command, args: osdk ? ["exec", "--no-deps", "--", "npm", "config", "get", "registry"] : ["config", "get", "registry"] });
  if (result.status !== 0) return osdk ? "osdk 配置的 npm 源/镜像（失败时退回 npm 配置的源）" : "npm 配置的源";
  try { const url = new URL(result.stdout!.trim().split(/\r?\n/).at(-1)!); url.username = ""; url.password = ""; url.search = ""; return url.toString(); }
  catch { return "包管理器配置的源"; }
}
export function runInstall(dir: string, osdk: boolean, run: Executor = execute, manifest = postgresManifest): "osdk" | "npm" {
  if (osdk && run(installCommand(dir, true)).status === 0) return "osdk";
  if (run(installCommand(dir, false)).status !== 0) throw new Error(`${label(manifest)} 驱动安装失败；请检查 npm 源和网络后运行 omem setup database --install-driver`);
  return "npm";
}
export function nativeArtifacts(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...nativeArtifacts(path));
    else if (/\.(node|dll|so|dylib|o|a)$/.test(entry.name)) found.push(path);
  }
  return found;
}
/** Stage separately so a failed upgrade preserves the installed version. No package scripts run. */
export function installDriver(dir: string, options: { osdk?: boolean; run?: Executor; manifest?: DriverManifest } = {}) {
  const manifest = options.manifest ?? postgresManifest;
  // A Windows drive root (such as D:\) already exists, and mkdir on it fails with EPERM on Windows even when recursive.
  if (!existsSync(dirname(dir))) mkdirSync(dirname(dir), { recursive: true });
  const stage = mkdtempSync(join(dirname(dir), `.${manifest.id}-install-`));
  try {
    writeFileSync(join(stage, "package.json"), manifest.manifest);
    writeFileSync(join(stage, "package-lock.json"), manifest.lock);
    const manager = runInstall(stage, options.osdk ?? hasOsdk(), options.run, manifest);
    if (nativeArtifacts(join(stage, "node_modules")).length) throw new Error(`${label(manifest)} 驱动出现原生编译产物，安装已停止`);
    writeFileSync(join(stage, "installed.json"), JSON.stringify({ digest: manifestDigest(manifest), manager }));
    const check = inspectDriver(stage, manifest);
    if (!check.ready) throw new Error(check.message);
    const backup = stage + "-previous";
    if (existsSync(dir)) renameSync(dir, backup);
    try { renameSync(stage, dir); } catch (error) { if (existsSync(backup)) renameSync(backup, dir); throw error; }
    rmSync(backup, { recursive: true, force: true });
    return manager;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
/** Resolve strictly inside the optional installation; no fallback to application node_modules. */
export function driverRequire(dir: string) {
  const require = createRequire(join(dir, "package.json"));
  return (name: string) => require(join(dir, "node_modules", name));
}
