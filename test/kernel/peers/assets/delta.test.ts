import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sqliteTestApp } from "../../../helpers.ts";
import { commitLibrary, git } from "../../../../src/core/git.ts";
import { createSpace, getSpace } from "../../../../src/core/spaces.ts";
import { cleanupFetched, mergeLibrary, type PullSelection } from "../../../../src/kernel/peers/pull.ts";
import { BaseChanged } from "../../../../src/kernel/peers/assets/delta.ts";
import { UNIT } from "../../../../src/kernel/peers/assets/io.ts";
import { encryptedFixture as receive } from "../secure/fixture.ts";

it("知识库和产物只传改动的块，保留历史、冲突和空文件，导入不展开目录", async () => {
  const local = await sqliteTestApp(), remote = await sqliteTestApp();
  const selection: PullSelection = { parts: ["library", "runs"], strip: true };
  const name = "测试材料.bin", source = join(remote.libraryDir, name), target = join(local.libraryDir, name);
  const payload = randomBytes(3 * UNIT + 71);
  const log = "artifact.bin", run = join(remote.runsDir, "demo");
  mkdirSync(run);
  writeFileSync(join(run, log), payload);
  writeFileSync(source, payload);
  writeFileSync(join(remote.libraryDir, "empty"), "");
  const tip = commitLibrary(remote.libraryDir, "first")!;
  try {
    const first = await receive(local, remote, selection);
    try {
      const [only] = readdirSync(first.dbDir);
      const ciphertext = readFileSync(join(first.dbDir, only));
      expect(ciphertext.includes(name)).toBe(false);
      expect(ciphertext.includes(payload.subarray(0, 64))).toBe(false);
      expect(existsSync(target)).toBe(false);
      await mergeLibrary(local, first);
      expect(git(local.libraryDir, ["merge-base", "--is-ancestor", tip, "HEAD"]).ok).toBe(true);
      expect(readFileSync(target).equals(payload)).toBe(true);
      expect(readFileSync(join(local.libraryDir, "empty"))).toHaveLength(0);
    } finally { cleanupFetched(first); }
    expect(existsSync(first.dbDir)).toBe(false);
    payload[UNIT + 7] ^= 1;
    writeFileSync(join(run, log), payload);
    const second = await receive(local, remote, selection);
    try {
      const { assets } = second.database!;
      expect(assets.stats.indexed).toBe(payload.length);
      expect(assets.stats.reused).toBeGreaterThanOrEqual(2 * UNIT);
      expect(assets.stats.received).toBeLessThan(UNIT + 65536);
      expect((await assets.get("library-history/objects.pack"))!.size).toBe(0);
      await mergeLibrary(local, second);
      expect(readFileSync(join(local.runsDir, "demo", log)).equals(payload)).toBe(true);
      expect(readdirSync(join(local.runsDir, "demo")).some(n => n.startsWith(log + ".local-"))).toBe(true);
    } finally { cleanupFetched(second); }
    // Plain working data can change after the offer, even when the index is stable.
    writeFileSync(join(remote.libraryDir, "untracked.bin"), payload);
    writeFileSync(join(local.libraryDir, "untracked.bin"), payload);
    await expect(receive(local, remote, { parts: ["library"] }, () => {
      rmSync(join(local.libraryDir, "untracked.bin"));
      rmSync(target);
      rmSync(join(local.runsDir, "demo"), { recursive: true });
    })).rejects.toBeInstanceOf(BaseChanged);
  } finally { local.db.close(); remote.db.close(); }
});

it("仓库复用已有提交和暂存对象，工作区改动独立保留，副本不依赖旧目录", async () => {
  const local = await sqliteTestApp(), remote = await sqliteTestApp();
  const root = join(remote.home, "repos", "project");
  mkdirSync(root, { recursive: true });
  const g = (...args: string[]) => {
    const result = git(root, args);
    if (!result.ok) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  g("init", "-q", "-b", "main");
  g("config", "user.name", "example");
  g("config", "user.email", "example@example.org");
  writeFileSync(join(root, "tracked"), randomBytes(2 * UNIT));
  g("add", ".");
  g("commit", "-qm", "main");
  g("branch", "side");
  writeFileSync(join(root, "index"), randomBytes(UNIT + 1));
  g("add", "index");
  const staged = g("rev-parse", ":index");
  writeFileSync(join(root, "index"), "working tree");
  writeFileSync(join(root, "other"), "untracked");
  await createSpace(remote, { id: "sample", name: "示例", kind: "repo", rootPath: root });
  const selection: PullSelection = { parts: ["repos"], strip: true };
  try {
    const first = await receive(local, remote, selection);
    try {
      expect(first.database!.assets.stats.indexed).toBe(2 * UNIT);
      expect(first.database!.assets.stats.received).toBeLessThan(4 * UNIT);
      await mergeLibrary(local, first);
    }
    finally { cleanupFetched(first); }
    const initial = (await getSpace(local, "sample")).rootPath!;
    expect(git(initial, ["rev-parse", ":index"]).stdout.trim()).toBe(staged);
    expect(readFileSync(join(initial, "index"), "utf8")).toBe("working tree");
    writeFileSync(join(root, "other"), "new untracked");
    const next = await receive(local, remote, selection);
    try {
      const files = next.database!.assets;
      expect(files.stats.received).toBeLessThan(65536);
      expect((await files.get("repositories/0/objects.pack"))!.size).toBe(0);
      await mergeLibrary(local, next);
      expect(files.stats.gitBases).toBeGreaterThan(0);
      const saved = join(local.home, "repos", "pulled", "sample-" + next.database!.manifest.repositories[0].revision);
      expect(initial).not.toEqual(saved);
      rmSync(initial, { recursive: true });
      expect(git(saved, ["fsck"]).ok).toBe(true);
      expect(git(saved, ["rev-parse", "side"]).stdout.trim()).toBe(g("rev-parse", "side"));
      expect(git(saved, ["rev-parse", ":index"]).stdout.trim()).toBe(staged);
      expect(readFileSync(join(saved, "other"), "utf8")).toBe("new untracked");
    } finally { cleanupFetched(next); }
  } finally { local.db.close(); remote.db.close(); }
});

it("来源端连续改未提交的文件，单边改动直接更新；两端另有修改时保留双方版本", async () => {
  const local = await sqliteTestApp(), remote = await sqliteTestApp();
  const path = "draft.md", source = join(remote.libraryDir, path), dest = join(local.libraryDir, path);
  async function merge() {
    const copy = await receive(local, remote, { parts: ["library"], strip: true });
    try { return await mergeLibrary(local, copy); }
    finally { cleanupFetched(copy); }
  }
  try {
    writeFileSync(source, "草稿 1\n");
    await merge();
    writeFileSync(source, "草稿 2\n");
    expect((await merge()).wiki?.conflicts).toEqual([]);
    expect(readFileSync(dest, "utf8")).toBe("草稿 2\n");
    const head = git(local.libraryDir, ["rev-parse", "HEAD"]).stdout;
    await merge();
    expect(git(local.libraryDir, ["rev-parse", "HEAD"]).stdout).toBe(head);
    writeFileSync(source, "对方的改动\n");
    writeFileSync(dest, "本机的改动\n");
    expect((await merge()).wiki?.conflicts).toEqual([path]);
    expect(readFileSync(dest, "utf8")).toBe("本机的改动\n");
    expect(readFileSync(join(local.libraryDir, "draft.remote.md"), "utf8")).toBe("对方的改动\n");
  } finally { local.db.close(); remote.db.close(); }
});

it("长行跨块时换算引用、中文和路径；同名附件前缀不同不改原件", async () => {
  const { rewritten } = await import("../../../../src/kernel/peers/assets/markdown.ts");
  const { installAttachments } = await import("../../../../src/kernel/peers/assets/install.ts");
  const { stagedFiles } = await import("../../../../src/kernel/peers/assets/store.ts");
  const { openScratchDb } = await import("../../../../src/core/db.ts");
  const local = await sqliteTestApp();
  const db = await openScratchDb(local.home);
  try {
    const payload = "x".repeat(5200) + "[原文](src:abcdef#L17-L20)\n./remote/代码/某文件\n" + "文".repeat(110_000);
    const raw = Buffer.from(payload);
    async function* chunks() {
      for (let at = 0; at < raw.length; at += 5211) yield raw.subarray(at, at + 5211);
    }
    const output: Buffer[] = [];
    for await (const chunk of rewritten(chunks(), { ids: new Map([["abcdef", "local"]]) }, new Map([["./remote", "./current"]])))
      output.push(chunk);
    expect(Buffer.concat(output).toString("utf8") === payload.replace("abcdef", "local").replace("./remote", "./current")).toBe(true);
    const files = await stagedFiles(db);
    const name = "fedcba9876543210.bin";
    const asset = files.writer("files/" + name, 0o600);
    await asset.append(Buffer.from("new file"));
    await asset.finish();
    writeFileSync(join(local.filesDir, name), "old");
    await expect(installAttachments(files, local.filesDir)).rejects.toThrow("同名附件");
    expect(readFileSync(join(local.filesDir, name), "utf8")).toBe("old");
  } finally { db.close(); local.db.close(); }
});
