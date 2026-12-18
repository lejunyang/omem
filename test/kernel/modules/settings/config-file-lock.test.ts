import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { configPath, editConfigDocument, readConfigDocument } from "../../../../src/core/config.ts";

const homes = new Set<string>();
function home() {
  const dir = mkdtempSync(join(tmpdir(), "omem-lock-"));
  homes.add(dir);
  return dir;
}
afterEach(() => {
  for (const dir of homes) rmSync(dir, { recursive: true, force: true });
  homes.clear();
});
const update = (dir: string) => editConfigDocument(dir, raw => {
  raw.count = (Number(raw.count) || 0) + 1;
  return { changed: true, result: raw.count };
});
const lib = pathToFileURL(join(process.cwd(), "src/core/config.ts")).href;
const childStart = `import { editConfigDocument } from ${JSON.stringify(lib)};
const [home, gate] = process.argv.slice(1);
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);`;

it("释放中断留下的空目录可直接恢复；不会删除非空的未知锁", () => {
  const dir = home(), lock = configPath(dir) + ".write-lock";
  mkdirSync(lock);
  expect(update(dir)).toBe(1);
  expect(existsSync(lock)).toBe(false);

  mkdirSync(lock);
  const foreign = join(lock, "owner-1234.json");
  writeFileSync(foreign, JSON.stringify({ pid: 2147483647, namespace: "foreign" }));
  expect(() => update(dir)).toThrow("另一进程正在保存设置");
  expect(existsSync(foreign)).toBe(true);
  expect(readConfigDocument(dir)).toEqual({ count: 1 });
});

it("同一路径覆盖既有文件，保留字段并遵守现有访问权限", () => {
  const dir = home(), path = configPath(dir);
  writeFileSync(path, JSON.stringify({ keep: "保留" }));
  if (process.platform !== "win32") chmodSync(path, 0o640);
  const old = statSync(path);
  expect(update(dir)).toBe(1);
  const next = statSync(path);
  if (process.platform !== "win32") {
    expect(next.mode & 0o777).toBe(old.mode & 0o777);
    expect(next.uid).toBe(old.uid);
  }
  expect(readConfigDocument(dir)).toEqual({ keep: "保留", count: 1 });
  expect(readdirSync(dir)).toEqual(["config.json"]);
});

it.skipIf(process.platform === "win32")("配置软链不被替换，读取和两种写路径指向同一文件", () => {
  const actual = home(), link = home();
  update(actual);
  symlinkSync(configPath(actual), configPath(link));
  expect(update(link)).toBe(2);
  expect(lstatSync(configPath(link)).isSymbolicLink()).toBe(true);
  expect(readConfigDocument(actual)).toEqual({ count: 2 });
  expect(readConfigDocument(link)).toEqual({ count: 2 });
});

it.skipIf(process.platform !== "linux")("识别被杀死的同一命名空间写入者，两个进程同时恢复也不丢更新", async () => {
  const dir = home(), lock = configPath(dir) + ".write-lock", gate = join(dir, "start");
  const owner = spawn(process.execPath, ["--input-type=module", "-e",
    childStart + `editConfigDocument(home, () => { sleep(30000); throw Error("unexpected"); });`, dir], { stdio: "ignore" });
  const ownerExit = once(owner, "exit");
  try {
    await vi.waitFor(() => expect(existsSync(lock)).toBe(true), { timeout: 10_000 });
    expect(() => update(dir)).toThrow("另一进程正在保存设置");
  } finally {
    owner.kill("SIGKILL");
    await ownerExit;
  }
  expect(existsSync(lock)).toBe(true);
  const deadMarker = join(lock, readdirSync(lock)[0]);
  expect(JSON.parse(readFileSync(deadMarker, "utf8")).pid).toBe(owner.pid);

  const race = childStart + `
import { existsSync, writeFileSync } from "node:fs";
const sawContention = gate + ".contended";
console.log("READY");
while (!existsSync(gate)) sleep(10);
for (let n = 0; ; n++) {
  try {
    editConfigDocument(home, raw => {
      const count = Number(raw.count) || 0;
      if (count === 0) {
        const end = Date.now() + 3000;
        while (!existsSync(sawContention) && Date.now() < end) sleep(10);
      }
      raw.count = count + 1;
      return { changed: true, result: null };
    });
    console.log(n);
    break;
  } catch (error) {
    if (error.status !== 409 || n >= 200) throw error;
    writeFileSync(sawContention, "");
    sleep(20);
  }
}`;
  const contenders = [0, 1].map(() => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", race, dir, gate], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "", error = "";
    child.stdout.on("data", text => { output += text; });
    child.stderr.on("data", text => { error += text; });
    return { child, exit: once(child, "exit"), output: () => output, error: () => error };
  });
  try {
    await vi.waitFor(() => expect(contenders.every(c => c.output().includes("READY"))).toBe(true), { timeout: 10_000 });
    writeFileSync(gate, "");
    const results = await Promise.all(contenders.map(c => c.exit));
    for (const [i, result] of results.entries()) expect(result, contenders[i].error()).toEqual([0, null]);
    expect(existsSync(gate + ".contended")).toBe(true);
    expect(readConfigDocument(dir)).toEqual({ count: 2 });
    expect(existsSync(lock)).toBe(false);
  } finally {
    for (const contender of contenders) if (contender.child.exitCode === null) contender.child.kill();
    await Promise.allSettled(contenders.map(c => c.exit));
  }
}, 30_000);
