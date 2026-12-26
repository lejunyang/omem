#!/usr/bin/env node
/**
 * Bring this checkout up to date and install it as the global `omem`:
 *
 *   node scripts/upgrade.ts [--restart] [--no-pull] [--no-global] [--no-sandbox-check] [--home <dir>]
 *   osdk run upgrade [--restart] …
 *
 * 1. git pull --ff-only          (skipped with --no-pull, or when this is not a git checkout)
 * 2. osdk install --no-deps, osdk deps   (the toolchain from osdk.toml, then [deps.pnpm]: only the app,
 *                                 from the registry osdk.toml names); without osdk, pnpm install
 *                                 --frozen-lockfile --filter @omem-ai/app with the machine's own registry
 * 3. the sandbox checks of the pulled code, before anything is built (scripts/sandbox-gate.ts): one the
 *    version in use passes and this one fails stops the update there; --no-sandbox-check skips it
 * 4. osdk run build (pnpm run build without osdk)
 * 5. npm install -g .            (links the global `omem` to this checkout; --no-global skips;
 *                                 a failure here, e.g. no permission, is reported and skipped)
 * 6. omem service restart        (only with --restart; --home picks the data directory)
 *
 * The remote `update` command (src/kernel/peers/peer-exec.ts) runs this with --no-global and
 * restarts the service itself.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { httpsOf } from "./git-url.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);
const homeAt = argv.indexOf("--home");
const home = homeAt >= 0 ? argv[homeAt + 1] : undefined;
const win = process.platform === "win32";

function step(title: string, cmd: string, args: string[], opts: { optional?: boolean } = {}) {
  console.log(`\n▶ ${title}`);
  // pnpm/npm are .cmd shims on Windows and need a shell; the arguments here are fixed.
  const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit", shell: win && cmd !== process.execPath });
  if (r.status === 0) return true;
  const why = r.error?.message ?? `退出码 ${r.status}`;
  if (opts.optional) {
    console.log(`  跳过：${title} 没有成功（${why}）`);
    return false;
  }
  console.error(`\n✗ ${title} 失败（${why}）`);
  process.exit(r.status || 1);
}

/** Nothing is built yet: when this stops the update, the running service still has every file it was started from. */
function sandboxCheck() {
  if (win || has("--no-sandbox-check") || !existsSync(join(root, "scripts", "sandbox-gate.ts"))) return;
  if (step("沙箱兼容检查", process.execPath, [join(root, "scripts", "sandbox-gate.ts"), ...(home ? ["--home", home] : [])], { optional: true })) return;
  console.error("\n✗ 新版本的沙箱检查没有通过，没有构建也没有重启，服务继续用现在的版本。修好后再更新；确认要更新就加 --no-sandbox-check");
  process.exit(1);
}

// SSH can fail under a process manager (no passwd entry for the uid, no agent): retry over https.
if (!has("--no-pull") && existsSync(join(root, ".git")) && !step("拉取最新代码", "git", ["pull", "--ff-only"], { optional: true })) {
  const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8" }).stdout?.trim() ?? "";
  const https = httpsOf(git("remote", "get-url", "origin"));
  const branch = git("symbolic-ref", "--quiet", "--short", "HEAD");
  // The pull did fetch, but origin's history was rewritten (a force push): no retry can fast-forward.
  // Run from the service (`omem peer exec <device> update`) the owner gets a card for this instead.
  const upstream = git("rev-parse", "--verify", "--quiet", "@{u}");
  const ancestor = (a: string, b: string) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: root }).status === 0;
  if (upstream && !ancestor("HEAD", upstream) && !ancestor(upstream, "HEAD")) {
    console.error(`\n✗ 本地 ${branch} 和 origin 分叉了，多半是 origin 的历史被改写过（强推）。确认本地没有要留的提交后：`);
    console.error(`  git update-ref refs/omem/before-reset/manual HEAD && git reset --hard @{u}`);
    console.error("  然后重新运行本脚本。");
    process.exit(1);
  }
  if (!https || !branch) {
    console.error("\n✗ 拉取最新代码 失败");
    process.exit(1);
  }
  step(`改用 https 拉取（${https}）`, "git", ["pull", "--ff-only", https, branch]);
}
if (spawnSync("osdk", ["--version"], { cwd: root, stdio: "ignore", shell: win }).status === 0) {
  // osdk installs the toolchain osdk.toml pins, then the app's dependencies ([deps.pnpm]) from the
  // registry it names, whatever this machine's .npmrc points at. osdk.toml is trusted first (its
  // install command and registry): this script builds and runs the checkout's own code anyway.
  // osdk writes what it resolved on this machine back into osdk.lock (a platform's tools, the deps
  // record). A deploy checkout must stay clean, or the next `git pull --ff-only` can refuse: a lock
  // that was clean before is put back.
  const lockClean = () => spawnSync("git", ["diff", "--quiet", "--", "osdk.lock"], { cwd: root }).status === 0;
  const cleanBefore = existsSync(join(root, ".git")) && lockClean();
  const restoreLock = () => {
    if (cleanBefore && !lockClean()) {
      spawnSync("git", ["checkout", "--", "osdk.lock"], { cwd: root });
      console.log("  osdk.lock 的本机改动已还原（保持检出干净）");
    }
  };
  // Also when a step fails: step() exits the process, and "exit" handlers still run (synchronously).
  process.on("exit", restoreLock);
  // Trust is bound to osdk.toml's content, so a changed one needs it again.
  step("信任 osdk.toml（osdk trust）", "osdk", ["--yes", "trust", join(root, "osdk.toml")]);
  // Which registry pnpm will use and why (read-only): the first thing to look at when installing fails.
  step("依赖源（osdk registry test pnpm）", "osdk", ["registry", "test", "pnpm"], { optional: true });
  // The toolchain, then the dependencies on their own: `osdk install` also rebuilds shims, and a machine
  // where two tools provide one command (a global `omem` linked into both node's and npm's prefix) fails
  // there after the dependencies are already in; that is the machine's to sort out, not a failed update.
  step("安装工具（osdk install --no-deps）", "osdk", ["--yes", "install", "--no-deps"], { optional: true });
  step("安装依赖（osdk deps）", "osdk", ["--yes", "deps"]);
  sandboxCheck();
  step("构建（osdk run build）", "osdk", ["--yes", "run", "build"]);
} else {
  // Without osdk: pnpm directly, with the machine's own registry. Without a TTY (peer update,
  // services) pnpm aborts instead of asking when it must rebuild node_modules.
  step("安装依赖", "pnpm", ["install", "--frozen-lockfile", "--filter", "@omem-ai/app", "--config.confirmModulesPurge=false"]);
  sandboxCheck();
  step("构建", "pnpm", ["run", "build"]);
}
if (!has("--no-global")) {
  // The package was called "omem", then "omem-assistant", before it became @omem-ai/app: a global
  // link under an old name owns the `omem` command, and npm would refuse to link the new one over it.
  const globalRoot = spawnSync("npm", ["root", "-g"], { cwd: root, encoding: "utf8", shell: win }).stdout?.trim();
  for (const old of ["omem", "omem-assistant"])
    if (globalRoot && existsSync(join(globalRoot, old))) step(`移除旧名字的全局 omem（npm uninstall -g ${old}）`, "npm", ["uninstall", "-g", old], { optional: true });
  step("安装为全局 omem（npm install -g .）", "npm", ["install", "-g", "."], { optional: true });
}
// Only for an external database: the optional driver packages, then the structure scripts for the new
// SQLite migrations. Loaded from the fresh build: this script itself must start on a checkout that has no
// node_modules yet, and its own imports predate the pull.
let databaseName = "PostgreSQL";
try {
  const [{ loadConfig }, { omemHome }, { driverStatus, upgradeDriver, migrateDatabase }] = await Promise.all([
    import(new URL("../dist/src/core/config.js", import.meta.url).href),
    import(new URL("../dist/src/core/home.js", import.meta.url).href),
    import(new URL("../dist/src/kernel/db/sql-driver/setup.js", import.meta.url).href),
  ]);
  const dataHome = home ?? omemHome(), databaseConfig = loadConfig(dataHome);
  if (driverStatus(databaseConfig, dataHome)) {
    if ((process.env.OMEM_DATABASE_BACKEND || databaseConfig.database.backend) === "mysql") databaseName = "MySQL";
    console.log(`\n▶ ${databaseName}：驱动依赖和表结构`);
    upgradeDriver(databaseConfig, dataHome);
    console.log(driverStatus(databaseConfig, dataHome)!.message);
    try {
      const result = await migrateDatabase(databaseConfig, dataHome);
      console.log(result.applied.length ? `  表结构 ${result.from} → ${result.to}` : `  表结构已是第 ${result.from} 版`);
    } catch (error) {
      // The service checks the version at start and says the same thing if it still differs.
      console.log(`  跳过：${databaseName} 表结构没有升级（${(error as Error).message}）。服务在版本对上之前不会启动`);
    }
  }
} catch (error) {
  console.log(`  跳过：${databaseName} 驱动依赖没有装好（${(error as Error).message}）。服务在装好之前不会启动`);
}
if (has("--restart")) step("重启后台服务", process.execPath, [join(root, "dist", "src", "cli.js"), ...(home ? ["--home", home] : []), "service", "restart"]);
console.log("\n✓ 完成");
