import { createHash } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

// Upstream local/release.json. Boot from the read-only image, never fetch a pre-booted phone.
export const version = "v0.0.1";
const source = `https://github.com/Aditya1404Sal/wasmdroid/releases/download/${version}/`;
export const page = {
  name: "wasmdroid-page.zip", bytes: 15_053_275,
  sha256: "6daa8e78ab22555c44db313e0c12d55e1583e4ff0b9abcc0e6a0c3dc9d743460",
};
export const image = {
  name: "android-25b3694716302df8.erofs", bytes: 983_195_648,
  sha256: "25b3694716302df89192b2b07dece3faf82a100e4ef8aae6566af6a4d2309847",
};
export const releaseDir = (home: string) => join(home, "remote", "wasmdroid", version);

export async function checkFile(file: string, asset: typeof page, full = true) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size !== asset.bytes) throw new Error(`${asset.name} 文件类型或长度不对，请重新取得原文件`);
  if (full) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    if (hash.digest("hex") !== asset.sha256) throw new Error(`${asset.name} SHA-256 不符，拒绝使用`);
  }
  return stat;
}

export async function installed(home: string) {
  const dir = releaseDir(home);
  try {
    for (const asset of [page, image]) await checkFile(join(dir, asset.name), asset, false);
    return true;
  } catch {
    return false;
  }
}

function download(dir: string, asset: typeof page) {
  return new Promise<void>((ok, fail) => {
    const child = spawn("osdk", ["cache", "fetch", source + asset.name, "--sha256", asset.sha256, "--output", asset.name], {
      cwd: dir, windowsHide: true, stdio: "inherit",
    });
    const error = () => fail(new Error(`下载 ${asset.name} 失败。请检查网络和 osdk（需要 0.0.17 或更新版），也可用 --from 指向已有文件的目录`));
    child.once("error", error);
    child.once("exit", status => status === 0 ? ok() : error());
  });
}

export async function setupEmulator(home: string, options: { check?: boolean; from?: string } = {}, log: (s: string) => void = console.log) {
  const dir = releaseDir(home);
  if (options.check && options.from) throw new Error("--check 和 --from 不能同时使用");
  if (existsSync(dir)) {
    for (const asset of [page, image]) await checkFile(join(dir, asset.name), asset);
  } else {
    if (options.check) throw new Error("尚未安装，请先运行 omem setup emulator");
    const root = join(home, "remote", "wasmdroid");
    await mkdir(root, { recursive: true, mode: 0o700 });
    const temp = await mkdtemp(join(root, "install-"));
    try {
      for (const asset of [page, image]) {
        log(`${options.from ? "导入" : "经 osdk 获取"} ${asset.name}（${(asset.bytes / 1048576).toFixed(1)} MiB）`);
        const dest = join(temp, asset.name);
        if (options.from) {
          const src = resolve(options.from, asset.name);
          await checkFile(src, asset, false);
          await copyFile(src, dest, constants.COPYFILE_FICLONE);
        } else await download(temp, asset);
        await checkFile(dest, asset);
      }
      await rename(temp, dir);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }
  log(`WasmDroid ${version} 页面和系统镜像已校验（SHA-256） · ${dir}`);
}
