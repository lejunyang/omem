import { spawnSync } from "node:child_process";
import { existsSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { all, run as sql } from "../../../src/core/db.ts";
import { candidates, compressedSummary, deleteCompressedOriginals, encodePlan, mediaJobState, memoryEstimate, resumeMediaJob, setMediaMemoryForTests, startMediaJob, tickAutoCompress, type CompressOptions, type MediaJob } from "../../../src/kernel/base/media/media.ts";
import { hasStoredFile, markStoredFileAdded, storedName } from "../../../src/kernel/db/stored-files.ts";
import { scanStorage } from "../../../src/kernel/db/storage-scan.ts";
import { setToolResolverForTests, toolCommand } from "../../../src/core/tools.ts";
import { keepOriginal } from "../../../src/context/sources/import.ts";
import { sqliteOnly, testApp } from "../../helpers.ts";

const app = await testApp();
afterAll(() => app.db.close());

const opts = (o: Partial<CompressOptions> = {}): CompressOptions => ({ types: ["image", "video", "audio"], mode: "lossy", quality: "medium", maxSide: 0, minBytes: 0, deleteOriginals: true, limit: 0, ...o });
const ALL = ["libwebp", "libwebp_anim", "libsvtav1", "libx264", "libopus", "aac", "flac"];

describe("media compression", () => {
  it("plans each kind by mode and available encoders", () => {
    expect(encodePlan("a.png", "image", opts({ mode: "lossless" }), ALL)).toMatchObject({ ext: ".webp", codec: "webp-lossless" });
    expect(encodePlan("a.gif", "image", opts(), ALL)).toMatchObject({ ext: ".webp", args: expect.arrayContaining(["libwebp_anim", "-loop"]) });
    expect(encodePlan("a.mov", "video", opts(), ALL)).toMatchObject({ ext: ".mp4", codec: "av1" });
    expect(encodePlan("a.mov", "video", opts(), ["libx264", "aac"])).toMatchObject({ codec: "h264" });
    expect(encodePlan("a.mov", "video", opts({ mode: "lossless" }), ALL)).toMatch(/没有无损/);
    expect(encodePlan("a.wav", "audio", opts({ mode: "lossless" }), ALL)).toMatchObject({ ext: ".flac" });
    expect(encodePlan("a.mp3", "audio", opts(), ALL)).toMatchObject({ ext: ".ogg", codec: "opus" });
    expect(encodePlan("a.png", "image", opts(), [])).toMatch(/libwebp/);
    const scaled = encodePlan("a.mp4", "video", opts({ maxSide: 1280 }), ALL) as { args: string[] };
    expect(scaled.args.join(" ")).toContain("min(iw,1280)");
    // Video is never encoded larger than 4K, with or without a limit; sides stay even.
    const plain = (encodePlan("a.mp4", "video", opts(), ALL) as { args: string[] }).args.join(" ");
    expect(plain).toContain("min(iw,3840)");
    expect(plain).toContain("force_divisible_by=2");
    expect((encodePlan("a.mp4", "video", opts({ maxSide: 8000 }), ALL) as { args: string[] }).args.join(" ")).toContain("min(iw,3840)");
    expect((encodePlan("a.png", "image", opts(), ALL) as { args: string[] }).args).not.toContain("-vf");
    expect((encodePlan("a.png", "image", opts({ maxSide: 8000 }), ALL) as { args: string[] }).args.join(" ")).toContain("min(iw,8000)");
  });

  it("estimates memory from what is decoded and what is encoded", () => {
    const GiB = 2 ** 30;
    const k8 = memoryEstimate("video", { width: 7680, height: 4320 }, 3840);
    const hd = memoryEstimate("video", { width: 1920, height: 1080 }, 3840);
    // Measured peaks with SVT-AV1 lp=6: 5.5 GiB for 8K scaled to 4K, 1.2 GiB for 1080p.
    expect(k8).toBeGreaterThan(5.5 * GiB);
    expect(k8).toBeLessThan(10 * GiB);
    expect(hd).toBeGreaterThan(1.2 * GiB);
    expect(hd).toBeLessThan(3 * GiB);
    // Scaled down further: less to encode, the same to decode.
    expect(memoryEstimate("video", { width: 7680, height: 4320 }, 1920)).toBeLessThan(k8);
    expect(memoryEstimate("video", {}, 3840)).toBe(memoryEstimate("video", { width: 3840, height: 2160 }, 3840));
    expect(memoryEstimate("audio", {}, 0)).toBeLessThan(GiB);
  });

  it("picks candidates and skips what was tried with the same settings", async () => {
    writeFileSync(join(app.filesDir, "bbbbbbbbbbbbbbb1.png"), Buffer.alloc(3000));
    writeFileSync(join(app.filesDir, "bbbbbbbbbbbbbbb2.jpg"), Buffer.alloc(2000));
    writeFileSync(join(app.filesDir, "bbbbbbbbbbbbbbb3.webp"), Buffer.alloc(2000));
    writeFileSync(join(app.filesDir, "bbbbbbbbbbbbbbb4.pdf"), Buffer.alloc(2000));
    const names = async (o: CompressOptions) => (await candidates(app, o)).map((c) => c.name).filter((n) => n.startsWith("bbbb"));
    expect(await names(opts())).toEqual(["bbbbbbbbbbbbbbb1.png", "bbbbbbbbbbbbbbb2.jpg"]);
    // Lossless leaves JPEG alone: re-encoding it losslessly only grows it.
    expect(await names(opts({ mode: "lossless" }))).toEqual(["bbbbbbbbbbbbbbb1.png"]);
    expect(await names(opts({ minBytes: 2500 }))).toEqual(["bbbbbbbbbbbbbbb1.png"]);
    await sql(app.db, "insert into file_variants(original, status, mode, quality, original_bytes, created_at) values('bbbbbbbbbbbbbbb2.jpg', 'kept', 'lossy', 'medium', 2000, '')");
    expect(await names(opts())).toEqual(["bbbbbbbbbbbbbbb1.png"]);
    expect(await names(opts({ quality: "low" }))).toEqual(["bbbbbbbbbbbbbbb1.png", "bbbbbbbbbbbbbbb2.jpg"]);
  });

  it("skips pending rows and failures unless asked, and only takes files newer than `since`", async () => {
    writeFileSync(join(app.filesDir, "fffffffffffffff1.png"), Buffer.alloc(3000));
    writeFileSync(join(app.filesDir, "fffffffffffffff2.png"), Buffer.alloc(3000));
    writeFileSync(join(app.filesDir, "fffffffffffffff3.png"), Buffer.alloc(3000));
    const names = async (o: CompressOptions, since = 0) => (await candidates(app, o, since)).map((c) => c.name).filter((n) => n.startsWith("ffff"));
    await sql(app.db, "insert into file_variants(original, status, mode, quality, original_bytes, created_at) values('fffffffffffffff1.png', 'pending', 'lossy', 'medium', 3000, '')");
    // Lossless rows are recorded without a quality: a failure there is not retried either.
    await sql(app.db, "insert into file_variants(original, status, mode, quality, original_bytes, created_at) values('fffffffffffffff2.png', 'failed', 'lossless', '', 3000, '')");
    expect(await names(opts({ mode: "lossless", quality: "high" }))).toEqual(["fffffffffffffff3.png"]);
    expect(await names(opts({ mode: "lossless", retryFailed: true }))).toEqual(["fffffffffffffff2.png", "fffffffffffffff3.png"]);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(join(app.filesDir, "fffffffffffffff3.png"), old, old);
    // ctime moves with utimes, so `since` in the future leaves everything out and in the past keeps it.
    expect(await names(opts({ mode: "lossless" }), Date.now() + 60_000)).toEqual([]);
    expect(await names(opts({ mode: "lossless" }), Date.now() - 60_000)).toEqual(["fffffffffffffff3.png"]);
    await sql(app.db, "delete from file_variants where original like 'ffff%'");
  });

  it("marks a cut-off job as ended when ffmpeg is gone after the restart", async () => {
    const cut: Partial<MediaJob> = { options: opts(), startedAt: "", finishedAt: null, stopped: false, error: null, total: 3, totalBytes: 3, done: 1, kept: 0, failed: 0, processedBytes: 1, savedBytes: 0, running: [{ name: "x.png", type: "image", bytes: 1, progress: 0.5 }], recent: [] };
    await sql(app.db, "insert or replace into kv(key, value) values('media_compress_last', ?)", JSON.stringify(cut));
    expect((await mediaJobState(app))?.running).toEqual([]);
    setToolResolverForTests(() => null);
    try {
      expect(await resumeMediaJob(app)).toBeNull();
    } finally {
      setToolResolverForTests(null);
    }
    expect(await mediaJobState(app)).toMatchObject({ error: expect.stringMatching(/找不到 ffmpeg/), finishedAt: expect.any(String) });
    // Finished (not stopped) jobs are not resumed from the page either.
    expect(await resumeMediaJob(app, { stopped: true })).toBeNull();
  });

  it("opens the compressed copy under the original name", async () => {
    writeFileSync(join(app.filesDir, "ccccccccccccccc2.webp"), Buffer.from("small"));
    await sql(app.db, "insert into file_variants(original, status, file, mode, quality, original_bytes, bytes, created_at) values('ccccccccccccccc1.png', 'done', 'ccccccccccccccc2.webp', 'lossy', 'medium', 100, 5, '')");
    expect(await storedName(app, "ccccccccccccccc1.png")).toBe("ccccccccccccccc2.webp");
    expect(await hasStoredFile(app, "ccccccccccccccc9.png")).toBe(false);
    // The original wins while it is still there.
    writeFileSync(join(app.filesDir, "ccccccccccccccc1.png"), Buffer.alloc(100));
    expect(await storedName(app, "ccccccccccccccc1.png")).toBe("ccccccccccccccc1.png");
    expect((await compressedSummary(app)).originalsOnDisk.files).toBe(1);
    expect(await deleteCompressedOriginals(app)).toEqual({ files: 1, bytes: 100 });
    expect(existsSync(join(app.filesDir, "ccccccccccccccc1.png"))).toBe(false);
    expect(await storedName(app, "ccccccccccccccc1.png")).toBe("ccccccccccccccc2.webp");
  });

  it("does not bring a compressed original back when it is downloaded again", async () => {
    const src = join(app.home, "again.png");
    writeFileSync(src, Buffer.from("same bytes"));
    const name = await keepOriginal(app, src);
    const path = join(app.filesDir, name);
    expect(existsSync(path)).toBe(true);
    writeFileSync(join(app.filesDir, "ddddddddddddddd1.webp"), Buffer.from("x"));
    await sql(app.db, "insert into file_variants(original, status, file, mode, quality, original_bytes, bytes, created_at) values(?, 'done', 'ddddddddddddddd1.webp', 'lossy', 'medium', 10, 1, '')", name);
    await deleteCompressedOriginals(app);
    expect(await keepOriginal(app, src)).toBe(name);
    expect(existsSync(path)).toBe(false);
  });

  it.skipIf(!toolCommand("ffmpeg"))("compresses with ffmpeg and keeps references working", async () => {
    const ff = toolCommand("ffmpeg")!;
    const make = (name: string, args: string[]) => {
      const r = spawnSync(ff[0], [...ff.slice(1), "-hide_banner", "-loglevel", "error", "-y", ...args, join(app.filesDir, name)]);
      expect(r.status, String(r.stderr)).toBe(0);
    };
    make("eeeeeeeeeeeeeee1.bmp", ["-f", "lavfi", "-i", "testsrc=size=320x240", "-frames:v", "1"]);
    make("eeeeeeeeeeeeeee2.wav", ["-f", "lavfi", "-i", "sine=frequency=440:duration=2"]);
    make("eeeeeeeeeeeeeee3.mp4", ["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=1", "-c:v", "mjpeg", "-q:v", "2"]);
    await sql(app.db, "insert into lark_messages(message_id, chat_id, create_ms, resources) values('om_media', 'oc_1', 0, ?)", JSON.stringify({ k: { type: "image", file: "eeeeeeeeeeeeeee1.bmp" } }));
    const only = (o: CompressOptions) => ({ ...o, minBytes: 5_000 });
    await startMediaJob(app, only(opts({ mode: "lossless", types: ["image", "audio"] })));
    for (let i = 0; i < 600 && !(await mediaJobState(app))?.finishedAt; i++) await new Promise((r) => setTimeout(r, 100));
    const job = (await mediaJobState(app))!;
    expect(job.error).toBeNull();
    const rows = await all<{ original: string; status: string; file: string }>(app.db, "select original, status, file from file_variants where original like 'eeee%' order by original");
    expect(rows.map((r) => [r.original, r.status])).toEqual([["eeeeeeeeeeeeeee1.bmp", "done"], ["eeeeeeeeeeeeeee2.wav", "done"]]);
    expect(rows[0].file).toMatch(/^[a-f0-9]{16}\.webp$/);
    expect(rows[1].file).toMatch(/\.flac$/);
    expect(existsSync(join(app.filesDir, "eeeeeeeeeeeeeee1.bmp"))).toBe(false);
    expect(await storedName(app, "eeeeeeeeeeeeeee1.bmp")).toBe(rows[0].file);
    // The storage report counts the copy where the original was referenced.
    if (!sqliteOnly("占用扫描按 SQLite 文件统计（dbstat、空闲页）")) {
      const report = scanStorage(app.home);
      expect(report.files.largest.find((f) => f.name === rows[0].file)?.origin).toBe("chat");
    }

    await startMediaJob(app, only(opts({ types: ["video"] })));
    for (let i = 0; i < 1200 && !(await mediaJobState(app))?.finishedAt; i++) await new Promise((r) => setTimeout(r, 100));
    const video = (await all<{ status: string; file: string | null; error: string | null }>(app.db, "select status, file, error from file_variants where original = 'eeeeeeeeeeeeeee3.mp4'"))[0];
    expect(video.status, video.error ?? "").toBe("done");
    expect(video.file).toMatch(/\.mp4$/);

    // Cut off by a crash: a copy renamed in but not yet recorded as done is undone, and the rest is done
    // with the counts carried on.
    app.config.media.concurrency = 2;
    make("eeeeeeeeeeeeeee4.bmp", ["-f", "lavfi", "-i", "testsrc=size=320x240", "-frames:v", "1"]);
    make("eeeeeeeeeeeeeee5.bmp", ["-f", "lavfi", "-i", "testsrc2=size=320x240", "-frames:v", "1"]);
    writeFileSync(join(app.filesDir, "eeeeeeeeeeeeeee6.webp"), Buffer.from("half done"));
    await sql(app.db, "insert into file_variants(original, status, file, mode, quality, original_bytes, created_at) values('eeeeeeeeeeeeeee4.bmp', 'pending', 'eeeeeeeeeeeeeee6.webp', 'lossless', '', 1, '')");
    const cut = { ...job, options: only(opts({ mode: "lossless", types: ["image"] })), finishedAt: null, done: 2, kept: 0, failed: 0, running: [] };
    await sql(app.db, "insert or replace into kv(key, value) values('media_compress_last', ?)", JSON.stringify(cut));
    expect(await resumeMediaJob(app)).not.toBeNull();
    for (let i = 0; i < 600 && !(await mediaJobState(app))?.finishedAt; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await mediaJobState(app)).toMatchObject({ done: 4, total: 4, resumed: 1, error: null });
    expect(existsSync(join(app.filesDir, "eeeeeeeeeeeeeee6.webp"))).toBe(false);
    expect(await all(app.db, "select 1 from file_variants where status = 'pending'")).toEqual([]);

    // media.auto: only what is stored after it was turned on.
    make("eeeeeeeeeeeeeee7.bmp", ["-f", "lavfi", "-i", "testsrc=size=320x240", "-frames:v", "1"]);
    app.config.media.auto = { ...app.config.media.auto, enabled: true, mode: "lossless", minBytes: 5_000 };
    expect(await tickAutoCompress(app)).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    make("eeeeeeeeeeeeeee8.bmp", ["-f", "lavfi", "-i", "testsrc2=size=320x240", "-frames:v", "1"]);
    markStoredFileAdded();
    expect((await tickAutoCompress(app))?.auto).toBe(true);
    for (let i = 0; i < 600 && !(await mediaJobState(app))?.finishedAt; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await storedName(app, "eeeeeeeeeeeeeee8.bmp")).toMatch(/\.webp$/);
    expect(existsSync(join(app.filesDir, "eeeeeeeeeeeeeee7.bmp"))).toBe(true);
    // Nothing new stored: the next tick does nothing.
    expect(await tickAutoCompress(app)).toBeNull();
    // A file stored by name: only it is looked at (the folder is not read again), and it is compressed.
    make("eeeeeeeeeeeeeee9.bmp", ["-f", "lavfi", "-i", "testsrc=size=320x240", "-frames:v", "1"]);
    make("eeeeeeeeeeeeeeea.bmp", ["-f", "lavfi", "-i", "testsrc2=size=320x240", "-frames:v", "1"]);
    markStoredFileAdded("eeeeeeeeeeeeeee9.bmp");
    expect((await tickAutoCompress(app))?.total).toBe(1);
    for (let i = 0; i < 600 && !(await mediaJobState(app))?.finishedAt; i++) await new Promise((r) => setTimeout(r, 100));
    expect(await storedName(app, "eeeeeeeeeeeeeee9.bmp")).toMatch(/\.webp$/);
    expect(await storedName(app, "eeeeeeeeeeeeeeea.bmp")).toBe("eeeeeeeeeeeeeeea.bmp");
    expect(await tickAutoCompress(app)).toBeNull();
  }, 180_000);

  it.skipIf(!toolCommand("ffmpeg"))("waits for memory, stops an encode when memory runs out, and gives up a file that was cut off twice", async () => {
    const ff = toolCommand("ffmpeg")!;
    const make = (name: string, args: string[]) => {
      const r = spawnSync(ff[0], [...ff.slice(1), "-hide_banner", "-loglevel", "error", "-y", ...args, join(app.filesDir, name)]);
      expect(r.status, String(r.stderr)).toBe(0);
    };
    const GiB = 2 ** 30;
    let available = 0.5 * GiB;
    setMediaMemoryForTests({ available: () => available, total: () => 16 * GiB, rss: () => null }, { waitAloneMs: 60_000 });
    const until = async (ok: () => boolean | Promise<boolean>, ms = 60_000) => {
      for (let t = 0; t < ms && !await ok(); t += 20) await new Promise((r) => setTimeout(r, 20));
      expect(await ok()).toBe(true);
    };
    const variant = async (name: string) => (await all<{ status: string; error: string | null }>(app.db, "select status, error from file_variants where original = ?", name))[0];
    try {
      app.config.media.concurrency = 2;
      // Not enough free: the file waits and says so; once memory is there it is compressed.
      make("mmmmmmmmmmmmmmm1.mp4", ["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=1", "-c:v", "mjpeg", "-q:v", "2"]);
      await startMediaJob(app, opts({ types: ["video"], minBytes: 0 }));
      await until(async () => (await mediaJobState(app))?.running.some((r) => r.name === "mmmmmmmmmmmmmmm1.mp4" && r.waiting) ?? false);
      await new Promise((r) => setTimeout(r, 200));
      expect(await variant("mmmmmmmmmmmmmmm1.mp4")).toBeUndefined();
      available = 64 * GiB;
      await until(async () => !!(await mediaJobState(app))?.finishedAt);
      expect((await variant("mmmmmmmmmmmmmmm1.mp4"))?.status).toBe("done");

      // Memory falls below the floor while ffmpeg runs: that encode is stopped and recorded as failed.
      make("mmmmmmmmmmmmmmm2.mp4", ["-f", "lavfi", "-i", "testsrc=size=640x480:rate=30:duration=60", "-c:v", "mjpeg", "-q:v", "2"]);
      await startMediaJob(app, opts({ types: ["video"], minBytes: 0 }));
      await until(async () => (await mediaJobState(app))?.running.some((r) => r.name === "mmmmmmmmmmmmmmm2.mp4" && r.waiting === false) ?? false);
      await new Promise((r) => setTimeout(r, 100));
      available = 0.1 * GiB;
      await until(async () => !!(await mediaJobState(app))?.finishedAt);
      expect(await variant("mmmmmmmmmmmmmmm2.mp4")).toMatchObject({ status: "failed", error: expect.stringMatching(/可用内存只剩/) });
      expect(existsSync(join(app.filesDir, "mmmmmmmmmmmmmmm2.mp4"))).toBe(true);
      available = 64 * GiB;

      // Cut off while compressing two files: the one cut off before is given up, the other is done.
      make("mmmmmmmmmmmmmmm3.bmp", ["-f", "lavfi", "-i", "testsrc=size=320x240", "-frames:v", "1"]);
      make("mmmmmmmmmmmmmmm4.bmp", ["-f", "lavfi", "-i", "testsrc2=size=320x240", "-frames:v", "1"]);
      const o = opts({ mode: "lossless", types: ["image"], minBytes: 0 });
      const cut: MediaJob = { options: o, startedAt: "", finishedAt: null, stopped: false, error: null, total: 2, totalBytes: 2, done: 0, kept: 0, failed: 0, processedBytes: 0, savedBytes: 0,
        running: [{ name: "mmmmmmmmmmmmmmm3.bmp", type: "image", bytes: 1, progress: 0 }, { name: "mmmmmmmmmmmmmmm4.bmp", type: "image", bytes: 1, progress: 0 }], recent: [], interrupted: { "mmmmmmmmmmmmmmm3.bmp": 1 } };
      await sql(app.db, "insert or replace into kv(key, value) values('media_compress_last', ?)", JSON.stringify(cut));
      expect(await resumeMediaJob(app)).not.toBeNull();
      await until(async () => !!(await mediaJobState(app))?.finishedAt);
      expect(await variant("mmmmmmmmmmmmmmm3.bmp")).toMatchObject({ status: "failed", error: expect.stringMatching(/两次/) });
      expect((await variant("mmmmmmmmmmmmmmm4.bmp"))?.status).toBe("done");
      expect((await mediaJobState(app))?.interrupted).toEqual({ "mmmmmmmmmmmmmmm3.bmp": 2, "mmmmmmmmmmmmmmm4.bmp": 1 });
    } finally {
      setMediaMemoryForTests(null);
    }
  }, 180_000);
});
