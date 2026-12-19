import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type JSZip from "jszip";
import { checkFile, image, page, releaseDir } from "./release.ts";

export type Memory = 2048 | 3072 | 4096;
export type Package = { files: JSZip; disk: string };
const verified = new Map<string, { stamp: string; ready: Promise<Package> }>();

/** The only executable assets are in the pinned zip. Neither the CLI nor a request extracts it to disk. */
export async function loadRelease(home: string) {
  const dir = releaseDir(home);
  const zip = join(dir, page.name), disk = join(dir, image.name);
  const stamp = (await Promise.all([lstat(zip), lstat(disk)])).map(s => [s.ino, s.size, s.ctimeMs, s.mtimeMs].join(":")).join("/");
  const cached = verified.get(dir);
  if (cached?.stamp === stamp) return cached.ready;
  const ready = (async () => {
    await checkFile(zip, page, false);
    const buffer = await readFile(zip);
    if (createHash("sha256").update(buffer).digest("hex") !== page.sha256) throw new Error("WasmDroid 页面未通过校验");
    const JSZip = (await import("jszip")).default;
    const files = await JSZip.loadAsync(buffer);
    await checkFile(disk, image);
    return { files, disk };
  })();
  verified.set(dir, { stamp, ready });
  try {
    return await ready;
  } catch (e) {
    if (verified.get(dir)?.ready === ready) verified.delete(dir);
    throw e;
  }
}

export function phoneScript(source: string, memory: Memory) {
  // Local v0.0.1 has a fixed RAM check even for local saves. Never mix its 2 GiB quick-start
  // snapshots with a different memory size. Allow up to 2 GiB of unpacked sparse save data.
  const edits = [
    ["uo=2048,fo=", `uo=${memory},fo=`],
    ["n.memoryMiB>2048", "n.memoryMiB>uo"],
    ["po=1024**3,mo=", "po=2*1024**3,mo="],
    ["r,i=t.plan,a=1", "r,i=void 0,a=1"],
  ];
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2) throw new Error("WasmDroid 页面版本与内存配置不匹配");
    source = source.replace(before, after);
  }
  return source;
}

// Runs only inside this phone's frame and its dedicated workers, before the upstream code.
// CPU, cache and saved-phone choices need the same namespace as snapshots and disk blocks.
function storageScope(prefix: string) {
  const storage = navigator.storage;
  if (storage?.getDirectory) {
    const root = storage.getDirectory.bind(storage);
    storage.getDirectory = async () => (await root()).getDirectoryHandle(prefix, { create: true });
  }
  const db = globalThis.indexedDB;
  if (db) {
    const open = db.open.bind(db), drop = db.deleteDatabase.bind(db);
    db.open = (name, version) => open(prefix + name, version);
    db.deleteDatabase = name => drop(prefix + name);
  }
  const locks = navigator.locks;
  if (locks) {
    const request = locks.request.bind(locks);
    locks.request = ((name: string, ...args: unknown[]) => Reflect.apply(request, locks, [prefix + name, ...args])) as LockManager["request"];
  }
  if (typeof Storage !== "undefined") {
    const p = Storage.prototype;
    const { getItem, setItem, removeItem } = p;
    p.getItem = function (k) { return getItem.call(this, prefix + k); };
    p.setItem = function (k, v) { setItem.call(this, prefix + k, v); };
    p.removeItem = function (k) { removeItem.call(this, prefix + k); };
  }
}

const types: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript", mjs: "text/javascript", wasm: "application/wasm",
  css: "text/css", woff2: "font/woff2", svg: "image/svg+xml", json: "application/json", md: "text/plain; charset=utf-8",
};

export async function asset(files: JSZip, name: string, config: { base: string; scope: string; memory: Memory; client: string }) {
  const file = files.file(name);
  const ext = name.split(".").at(-1)!;
  if (!file || !Object.hasOwn(types, ext)) return null;
  const type = types[ext];
  if (!["html", "js", "css", "mjs"].includes(ext)) return { type, data: await file.async("nodebuffer") };
  let data = await file.async("string");
  if (name === "assets/android-DA4Iv_QD.js") data = phoneScript(data, config.memory);
  // Absolute URLs in the release are relative to the phone, including requests made by workers.
  data = data.replace(/(["'`(=])\/(?=assets\/|_android\/|files\/|lineage\/|session\b|releases\.json)/g, "$1" + config.base);
  const init = `(${storageScope.toString()})(${JSON.stringify(config.scope)});\n`;
  if (name === "index.html") data = data.replace("<head>", () => `<head><script>${init}${config.client}</script>`);
  if (/^assets\/(web-(cpu|worker)-entry|save-pool-worker)-/.test(name)) data = init + data;
  return { data: Buffer.from(data), type };
}

/** WasmDroid reads its base image in ranges. Never allocate a whole image per request. */
export function range(header: string | undefined, size: number) {
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !match[1] && !match[2]) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end && start < size ? { start, end } : null;
}
