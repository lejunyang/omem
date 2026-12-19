import { createHash } from "node:crypto";
import { mkdtemp, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import JSZip from "jszip";
import { expect, it } from "vitest";
import { checkFile, installed, page, setupEmulator } from "../../../../src/adapters/remote/emulator/release.ts";
import { asset, phoneScript, range } from "../../../../src/adapters/remote/emulator/bundle.ts";
import { action } from "../../../../src/adapters/remote/emulator/commands.ts";
import { permitsAddress } from "../../../../src/adapters/remote/emulator/network.ts";

it("checks length, type and SHA-256 before accepting local files", async () => {
  const home = await mkdtemp(join(tmpdir(), "phone-test-"));
  const example = { name: "data", bytes: 4, sha256: createHash("sha256").update("test").digest("hex") };
  const file = join(home, example.name);
  await writeFile(file, "test");
  await expect(checkFile(file, example)).resolves.toHaveProperty("size", 4);
  await writeFile(file, "fail");
  await expect(checkFile(file, example)).rejects.toThrow(/SHA-256/);
  await expect(checkFile(file, page)).rejects.toThrow(/长度/);
  if (process.platform !== "win32") {
    const alias = join(home, "alias");
    await symlink(file, alias);
    await expect(checkFile(alias, example)).rejects.toThrow(/类型/);
  }
});

it("checks without installing, leaves no partial install or usable phone after a failed import", async () => {
  const home = await mkdtemp(join(tmpdir(), "phone-setup-"));
  await expect(setupEmulator(home, { check: true })).rejects.toThrow(/尚未安装/);
  expect(await readdir(home)).toEqual([]);
  await writeFile(join(home, page.name), "not a release");
  await expect(setupEmulator(home, { from: home }, () => {})).rejects.toThrow(/长度/);
  expect(await readdir(join(home, "remote", "wasmdroid"))).toEqual([]);
  expect(await installed(home)).toBe(false);
});

it("serves byte ranges without wrapping offsets or accepting multiple ranges", () => {
  expect(range(undefined, 90)).toEqual({ start: 0, end: 89 });
  expect(range("bytes=3-10", 90)).toEqual({ start: 3, end: 10 });
  expect(range("bytes=-7", 90)).toEqual({ start: 83, end: 89 });
  expect(range("bytes=40-", 90)).toEqual({ start: 40, end: 89 });
  expect(range("bytes=40-180", 90)).toEqual({ start: 40, end: 89 });
  for (const bad of ["bytes=-", "bytes=-0", "bytes=90-", "bytes=4-3", "bytes=0-1,5-7", "items=1-2"])
    expect(range(bad, 90)).toBeNull();
});

it("rewrites only the pinned page, worker and image URLs, scopes browser storage and preserves binary assets", async () => {
  const js = "uo=2048,fo=0;n.memoryMiB>2048;po=1024**3,mo=0;r,i=t.plan,a=1";
  for (const value of [2048, 3072, 4096] as const) {
    const patched = phoneScript(js, value);
    expect(patched).toContain(`uo=${value},fo=`);
    expect(patched).toContain("n.memoryMiB>uo");
    expect(patched).toContain("po=2*1024**3");
    expect(patched).not.toContain("i=t.plan");
  }
  expect(() => phoneScript(js + js, 3072)).toThrow();
  expect(() => phoneScript("changed", 2048)).toThrow();
  const files = new JSZip();
  files.file("index.html", '<head><script src="/assets/android.js"></script></head>');
  files.file("assets/web-worker-entry-demo.js", 'fetch("/files/distros/test.erofs")');
  files.file("_android/kernel.wasm", Buffer.from([1, 2, 0, 255]));
  const opts = { base: "/phone/abcd/", scope: "profile-a", memory: 3072 as const, client: "test()" };
  const load = async (name: string) => (await asset(files, name, opts))?.data;
  expect((await load("index.html"))?.toString()).toContain('src="/phone/abcd/assets/android.js"');
  const worker = (await load("assets/web-worker-entry-demo.js"))!.toString();
  expect(worker).toContain("profile-a");
  expect(worker).toContain("/phone/abcd/files/distros/test.erofs");
  expect(await load("_android/kernel.wasm")).toEqual(Buffer.from([1, 2, 0, 255]));
  expect(await load("../private")).toBeUndefined();
});

it("only accepts typed screen actions with bounded arguments", () => {
  const swipe = { kind: "swipe", x: 1, y: 1, toX: 2, toY: 2 };
  expect(action.parse(swipe)).toEqual(swipe);
  for (const bad of [{ kind: "shell", cmd: "test" }, { kind: "save" }, { kind: "adb" }, { ...swipe, duration: 3400 },
    { ...swipe, x: -1 }, { ...swipe, extra: true }, { kind: "tap", x: 10.5, y: 0 }, { kind: "key", key: "power" },
    { kind: "text", text: "line\nbreak" }, { kind: "text", text: "a".repeat(257) }])
    expect(action.safeParse(bad).success).toBe(false);
});

it("keeps private, mapped and local addresses out of the relay, including literal fake IPs", () => {
  const ok = (host: string, ip: string) => permitsAddress(host, ip, "example.org", x => x === "8.8.4.4");
  for (const ip of ["0.0.0.0", "127.0.0.1", "10.0.0.1", "169.254.169.254", "192.168.0.1", "::1", "::ffff:127.0.0.1", "198.18.0.1", "8.8.4.4"])
    expect(ok("example.org", ip)).toBe(false);
  expect(ok("public.example", "8.8.8.8")).toBe(true);
  expect(ok("example.org", "198.18.1.4")).toBe(true);
  expect(ok("a.example.org", "198.18.1.4")).toBe(true);
  for (const host of ["198.18.1.4", "anotherexample.org", "example.org.test", "local"])
    expect(ok(host, "198.18.1.4")).toBe(false);
});
