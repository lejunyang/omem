import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { sqliteTestApp } from "../../helpers.ts";
import { fixtureExport } from "./secure/fixture.ts";
import { seal } from "../../../src/kernel/peers/secure/blocks.ts";
import { readSnapshot } from "../../../src/kernel/peers/secure/import.ts";
import { produce } from "../../../src/kernel/peers/secure/produce.ts";

it("restores Chinese names, Git history and safe relative links without private device files", async () => {
  const app = await sqliteTestApp();
  const dir = mkdtempSync(join(tmpdir(), "omem-import-"));
  try {
    mkdirSync(join(app.libraryDir, "示例库"));
    writeFileSync(join(app.libraryDir, "示例库", "说明.md"), "# 说明\n");
    appendFileSync(join(app.libraryDir, ".git", "config"), "\n[omem]\nlocalSetting = example\n");
    mkdirSync(join(app.libraryDir, ".git", "hooks"), { recursive: true });
    writeFileSync(join(app.libraryDir, ".git", "hooks", "post-merge"), "local");
    try {
      symlinkSync("old.log", join(app.libraryDir, "log"));
      symlinkSync("../secrets", join(app.libraryDir, "outside"));
    } catch (error) { if (process.platform !== "win32") throw error; }
    const memory = await fixtureExport(app.home, dir, { selection: { parts: ["library"] } });
    try {
      const { assets } = memory!;
      expect(await assets.text("library/示例库/说明.md")).toBe("# 说明\n");
      expect(readdirSync(dir)).toEqual([expect.stringMatching(/\.enc$/)]);
      expect(await assets.text("library/.git/config")).not.toContain("localSetting");
      expect(await assets.get("library/.git/hooks/post-merge")).toBeUndefined();
      expect(await assets.get("library/outside")).toBeUndefined();
      if (process.platform !== "win32") expect(await assets.get("library/log")).toMatchObject({ kind: "link", link: "old.log" });
    } finally { memory!.db.close(); }
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects an invalid stream before opening the destination database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-import-"));
  const file = join(dir, "data.enc");
  try {
    writeFileSync(file, "not an encrypted snapshot");
    await expect(readSnapshot(file, "abc", Buffer.alloc(32), dir, { selection: { parts: [] } })).rejects.toThrow("校验失败");
    expect(existsSync(join(dir, "omem.db"))).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("accepts only the requested attachment even in an authenticated stream", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-import-"));
  const file = join(dir, "download.enc");
  const id = randomBytes(16).toString("hex"), key = randomBytes(32);
  const files = ["0123456789abcdef.pdf"];
  try {
    for (const name of ["files/../omem.db", "files/2222222222222222.pdf", "library/.git/config", "files/..\\other"]) {
      const stream = [["attachments"], ["file", name, 384], ["end-file"], ["end"]].map(row => {
        const data = Buffer.from(JSON.stringify(row));
        const size = Buffer.alloc(4);
        size.writeUInt32BE(data.length);
        return Buffer.concat([size, data]);
      });
      for await (const block of seal(Readable.from([gzipSync(Buffer.concat(stream))]), id, key)) writeFileSync(file, block);
      await expect(readSnapshot(file, id, key, dir, { files })).rejects.toThrow(/范围|文件名/);
      expect(readdirSync(dir)).toEqual(["download.enc"]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("fails promptly and clears the sender key when ciphertext cannot be written", async () => {
  const app = await sqliteTestApp(), key = randomBytes(32);
  const output = new Writable({ write(_data, _encoding, cb) { cb(new Error("disk full")); } });
  try {
    writeFileSync(join(app.libraryDir, "data.bin"), randomBytes(3 * 1024 * 1024));
    await expect(produce(app.home, output, "demo", key, { selection: { parts: ["library"] } })).rejects.toThrow("disk full");
    expect(key.equals(Buffer.alloc(32))).toBe(true);
  } finally { app.db.close(); }
});
