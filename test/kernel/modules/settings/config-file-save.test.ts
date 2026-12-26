import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { configPath, editConfigDocument, readConfigDocument } from "../../../../src/core/config.ts";

const homes = new Set<string>();
function home() {
  const dir = mkdtempSync(join(tmpdir(), "omem-config-save-"));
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

it("同一路径覆盖既有文件，保留字段并遵守现有访问权限", async () => {
  const dir = home(), path = configPath(dir);
  writeFileSync(path, JSON.stringify({ keep: "保留" }));
  if (process.platform !== "win32") chmodSync(path, 0o640);
  const old = statSync(path);
  expect(await update(dir)).toBe(1);
  const next = statSync(path);
  if (process.platform !== "win32") {
    expect(next.mode & 0o777).toBe(old.mode & 0o777);
    expect(next.uid).toBe(old.uid);
  }
  expect(readConfigDocument(dir)).toEqual({ keep: "保留", count: 1 });
  expect(readdirSync(dir)).toEqual(["config.json"]);
});

it.skipIf(process.platform === "win32")("配置软链不被替换，读取和两种写路径指向同一文件", async () => {
  const actual = home(), link = home();
  await update(actual);
  symlinkSync(configPath(actual), configPath(link));
  expect(await update(link)).toBe(2);
  expect(lstatSync(configPath(link)).isSymbolicLink()).toBe(true);
  expect(readConfigDocument(actual)).toEqual({ count: 2 });
  expect(readConfigDocument(link)).toEqual({ count: 2 });
});
