import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { sqliteTestApp } from "../../../helpers.ts";
import { cleanupFetched, fetchRemote, mergeLibrary } from "../../../../src/kernel/peers/pull.ts";

it.skipIf(process.platform === "win32")("SSH 只用密文断点，断开后从本机已收到的位置继续，成功后双方都清理", async () => {
  const local = await sqliteTestApp(), remote = await sqliteTestApp();
  const bin = join(local.home, "bin"), name = "大文件.bin";
  mkdirSync(bin);
  writeFileSync(join(bin, "ssh"), `#!/bin/sh
set -eu
test "$3" = fixture
if [ ! -f "$0.cut" ]; then
  touch "$0.cut"
  /bin/sh -c "$4" | head -c 107000
  exit 255
fi
exec /bin/sh -c "$4"
`, { mode: 0o700 });
  vi.stubEnv("PATH", bin + ":" + process.env.PATH);
  const payload = randomBytes(2 * 1024 * 1024 + 35);
  writeFileSync(join(remote.libraryDir, name), payload);
  // Simulate an exit part way through writing an already authenticated attachment.
  const file = "0123456789abcdef.bin";
  writeFileSync(join(remote.filesDir, file), payload);
  writeFileSync(join(local.filesDir, file), payload.subarray(0, 377777));
  const logs: string[] = [];
  try {
    const copy = await fetchRemote(local, "fixture", remote.home, {
      selection: { parts: ["library", "files"], strip: true }, memoryOnly: true, retryMs: 5, stallMs: 5000,
      log: line => {
        logs.push(line);
        if (line.includes("连接中断")) {
          const dir = join(remote.home, "tmp/pull-ssh");
          expect(readdirSync(dir)).toEqual([expect.stringMatching(/^[a-f0-9]{32}\.enc$/)]);
          const bytes = readFileSync(join(dir, readdirSync(dir)[0]));
          expect(bytes.includes(payload.subarray(0, 64))).toBe(false);
          expect(bytes.includes(name)).toBe(false);
        }
      },
    });
    try {
      expect(logs.join(" ")).toMatch(/从密文第 106\d{3} 字节继续/);
      expect(readdirSync(join(remote.home, "tmp/pull-ssh"))).toHaveLength(0);
      expect(readdirSync(join(local.home, "tmp/pull-receive"))).toHaveLength(0);
      expect(existsSync(copy.libraryDir)).toBe(false);
      expect(copy.fetchedFiles).toEqual([file]);
      expect(readFileSync(join(local.filesDir, file))).toHaveLength(377777);
      await mergeLibrary(local, copy);
      expect(readFileSync(join(local.filesDir, file)).equals(payload)).toBe(true);
      expect(readFileSync(join(local.libraryDir, name)).equals(payload)).toBe(true);
    } finally { cleanupFetched(copy); }
  } finally { vi.unstubAllEnvs(); local.db.close(); remote.db.close(); }
});
