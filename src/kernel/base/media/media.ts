import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { cpus, freemem, setPriority, totalmem } from "node:os";
import { extname, join } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one, run, dbAfter, dbTurn } from "../../../core/db.ts";
import { mediaType, type MediaType } from "../../db/storage-scan.ts";
import { takeStoredFileAdded } from "../../db/stored-files.ts";
import { execFileAsync, type ExecError } from "../../runs/spawner.ts";
import { forgetTool, installArgs, installSpec, toolCommand, toolStatus } from "../../../core/tools.ts";

/**
 * Compressing stored media (files/): images to WebP, video to AV1 (H.264 when ffmpeg has no
 * SVT-AV1), audio to Opus or FLAC. References keep the original name; `file_variants` records
 * which file answers for it and stored-files.ts opens that one. A copy replaces the original only
 * when it saves at least 10%; otherwise the original is recorded as kept and not tried again
 * with the same settings.
 *
 * One job at a time in the server process, running up to `media.concurrency` ffmpeg at once at low
 * priority (read as it goes: a change applies to the running job). Each file waits until the memory
 * it is expected to take is free (see "memory" below); video is never encoded larger than 4K.
 * Progress is saved as it goes; a job cut off by a restart or crash carries on when the service
 * starts again (resumeMediaJob: the files that were being compressed then go last, one at a time,
 * and are given up after a second cut), and one stopped by hand continues from the page. Finished files are never redone: candidates()
 * skips what file_variants already has. A copy is renamed into files/ under a 'pending' row, so a
 * crash in between leaves nothing unaccounted for (cleanPending).
 *
 * `media.auto`: while ffmpeg is there, media stored after it was turned on is compressed by itself
 * (tickAutoCompress, after keepOriginal stores something new). Settings → 占用 drives all of it:
 * GET/POST /api/media….
 */
export type MediaKind = Extract<MediaType, "image" | "video" | "audio">;
export type CompressOptions = {
  types: MediaKind[];
  mode: "lossless" | "lossy";
  quality: "high" | "medium" | "low";
  /** Longest side for lossy images and video; 0 keeps the size. */
  maxSide: number;
  minBytes: number;
  deleteOriginals: boolean;
  /** Stop after this many files (a trial run); 0 for all. */
  limit: number;
  /** Try again files that failed with the same settings (normally skipped). */
  retryFailed?: boolean;
};
type Result = { name: string; type: MediaKind; status: "done" | "kept" | "failed"; from: number; to?: number; file?: string; error?: string };
export type MediaJob = {
  options: CompressOptions;
  startedAt: string;
  finishedAt: string | null;
  stopped: boolean;
  error: string | null;
  total: number;
  totalBytes: number;
  done: number;
  kept: number;
  failed: number;
  processedBytes: number;
  savedBytes: number;
  /** `waiting`: started, but waiting for memory before ffmpeg runs. */
  running: { name: string; type: MediaKind; bytes: number; progress: number; waiting?: boolean }[];
  recent: Result[];
  /** Started by media.auto for newly stored files. */
  auto?: boolean;
  /** Times it carried on after a restart or a stop. */
  resumed?: number;
  /** Files that were being compressed when the job was cut off, and how many times. */
  interrupted?: Record<string, number>;
};

const LAST = "media_compress_last";
const AUTO_SINCE = "media_auto_since";
const SAVE_RATIO = 0.9;
/** What lossless mode can do anything for: re-encoding already-compressed formats losslessly only grows them. */
const LOSSLESS: Record<MediaKind, RegExp> = { image: /^\.(png|bmp|tiff?|gif)$/, video: /^$/, audio: /^\.(wav|aiff?)$/ };
/** Lossy skips what is already in the target format. */
const LOSSY_SKIP: Record<MediaKind, RegExp> = { image: /^\.(webp|avif|svg|ico)$/, video: /^$/, audio: /^\.(opus|ogg)$/ };
const IMAGE_Q = { high: 88, medium: 80, low: 68 };
const AV1_CRF = { high: 30, medium: 36, low: 42 };
const X264_CRF = { high: 22, medium: 27, low: 31 };
const AUDIO_KBPS = { high: 96, medium: 64, low: 32 };
const VIDEO_AUDIO_KBPS = { high: 128, medium: 96, low: 64 };

// ---- ffmpeg ---------------------------------------------------------------------------

const WANTED = ["libwebp", "libwebp_anim", "libsvtav1", "libx264", "libopus", "aac", "flac"];
let encoders: { at: number; list: string[] } | null = null;
let install: { startedAt: string; log: string; done: Promise<void> } | null = null;
let installError: string | null = null;

function ffmpegEncoders(): string[] {
  if (encoders && Date.now() - encoders.at < 600_000) return encoders.list;
  const cmd = toolCommand("ffmpeg");
  let list: string[] = [];
  if (cmd) {
    const r = spawnSync(cmd[0], [...cmd.slice(1), "-hide_banner", "-encoders"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    const names = new Set(String(r.stdout ?? "").split("\n").map((l) => /^\s*[VAS][\w.]{5}\s+(\S+)/.exec(l)?.[1]).filter(Boolean) as string[]);
    list = WANTED.filter((e) => names.has(e));
  }
  encoders = { at: Date.now(), list };
  return list;
}

let tools: { at: number; ffmpeg: ReturnType<typeof toolStatus>; ffprobe: ReturnType<typeof toolStatus> } | null = null;
/** Is ffmpeg there, how it is reached, and what it can encode to. Cached: the page polls it while a job runs. */
export function ffmpegStatus() {
  if (!tools || Date.now() - tools.at > 600_000) tools = { at: Date.now(), ffmpeg: toolStatus("ffmpeg"), ffprobe: toolStatus("ffprobe") };
  const { ffmpeg, ffprobe } = tools;
  return {
    spec: installSpec("ffmpeg")!,
    command: `osdk ${installArgs("ffmpeg").join(" ")}`,
    ffmpeg,
    ffprobe,
    encoders: ffmpeg.installed ? ffmpegEncoders() : [],
    installing: install ? { startedAt: install.startedAt, log: install.log.slice(-2000) } : null,
    installError,
  };
}

/** `osdk use -g conda:ffmpeg` in the background (the download takes a minute or two). */
export function startFfmpegInstall() {
  if (install) return install.done;
  installError = null;
  const state = { startedAt: new Date().toISOString(), log: "", done: Promise.resolve() };
  state.done = new Promise<void>((ok) => {
    const p = spawn("osdk", installArgs("ffmpeg"), { windowsHide: true, shell: process.platform === "win32" });
    const take = (d: Buffer) => { state.log = (state.log + d.toString()).slice(-8000); };
    p.stdout.on("data", take);
    p.stderr.on("data", take);
    p.on("error", (e) => { installError = e.message; });
    p.on("close", (code) => {
      forgetTool("ffmpeg");
      forgetTool("ffprobe");
      encoders = null;
      tools = null;
      if (code !== 0 && !installError) installError = state.log.trim().split("\n").pop() || `osdk 退出码 ${code}`;
      else if (code === 0 && !toolCommand("ffmpeg")) installError = "安装完成，但找不到能运行的 ffmpeg";
      install = null;
      ok();
    });
  });
  install = state;
  return state.done;
}

// ---- candidates -----------------------------------------------------------------------

type Candidate = { name: string; type: MediaKind; bytes: number };
type Variant = { original: string; status: string; file: string | null; mode: string; quality: string; original_bytes: number; bytes: number | null };

function eligible(name: string, type: MediaKind, mode: CompressOptions["mode"]) {
  const ext = extname(name).toLowerCase();
  return mode === "lossless" ? LOSSLESS[type].test(ext) : !LOSSY_SKIP[type].test(ext);
}

/**
 * Stored media files that compressing with these settings would try, largest first. `only`: look at
 * these names alone (files just stored: never a compressed copy), without reading the folder and
 * every variant.
 */
export async function candidates(app: App, o: Pick<CompressOptions, "types" | "mode" | "quality" | "minBytes" | "retryFailed">, since = 0, only?: string[]): Promise<Candidate[]> {
  const variants = only
    ? await all<Variant>(app.db, "select original, status, file, mode, quality from file_variants where original in (select value from json_each(?))", JSON.stringify(only))
    : await all<Variant>(app.db, "select original, status, file, mode, quality from file_variants");
  const outputs = new Set(only ? [] : variants.filter((v) => v.file && v.file !== v.original).map((v) => v.file));
  const tried = new Map(variants.map((v) => [v.original, v]));
  const out: Candidate[] = [];
  let names: string[] = only ?? [];
  if (!only) names = await readdir(app.filesDir).catch(() => []); // no files yet
  const fitting: { name: string; type: MediaKind }[] = [];
  for (const name of names) {
    const type = mediaType(name);
    if (!o.types.includes(type as MediaKind) || outputs.has(name) || !eligible(name, type as MediaKind, o.mode)) continue;
    const v = tried.get(name);
    if (v && (v.status === "done" || v.status === "pending" || (v.mode === o.mode && v.quality === (o.mode === "lossy" ? o.quality : "") && !(o.retryFailed && v.status === "failed")))) continue;
    fitting.push({ name, type: type as MediaKind });
  }
  // Tens of thousands of files: looked at some at a time, off the main thread.
  for (let i = 0; i < fitting.length; i += 64)
    await Promise.all(fitting.slice(i, i + 64).map(async ({ name, type }) => {
      const st = await stat(join(app.filesDir, name)).catch(() => null);
      if (!st?.isFile() || st.size < o.minBytes) return;
      // A copy may keep the source's mtime (CopyFile on Windows): it arrived at the latest of the three.
      if (since && Math.max(st.mtimeMs, st.ctimeMs, st.birthtimeMs) < since) return;
      out.push({ name, type, bytes: st.size });
    }));
  return out.sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1));
}

/** What is compressed so far, and how much the originals still on disk take. */
export async function compressedSummary(app: App) {
  const rows = await all<Variant>(app.db, "select original, status, file, original_bytes, bytes from file_variants where status = 'done'");
  let originalBytes = 0, bytes = 0, kept = 0, keptBytes = 0;
  // One listing instead of a look at each of tens of thousands of files.
  const there = new Set(await readdir(app.filesDir).catch(() => [] as string[]));
  for (const r of rows) {
    originalBytes += r.original_bytes;
    bytes += r.bytes ?? 0;
    if (there.has(r.original)) { kept++; keptBytes += r.original_bytes; }
  }
  const n = async (status: string) => (await one<{ n: number }>(app.db, "select count(*) n from file_variants where status = ?", status))?.n ?? 0;
  const failed = await n("failed");
  return { files: rows.length, originalBytes, bytes, originalsOnDisk: { files: kept, bytes: keptBytes }, skipped: failed + await n("kept"), failed };
}

/** Per type, what the default lossy and lossless settings would try. */
export async function mediaOverview(app: App) {
  const types: MediaKind[] = ["image", "video", "audio"];
  const sum = (list: Candidate[]) => Object.fromEntries(types.map((t) => {
    const of = list.filter((c) => c.type === t);
    return [t, { files: of.length, bytes: of.reduce((s, c) => s + c.bytes, 0) }];
  }));
  return {
    lossy: sum(await candidates(app, { types, mode: "lossy", quality: "medium", minBytes: 0 })),
    lossless: sum(await candidates(app, { types, mode: "lossless", quality: "high", minBytes: 0 })),
  };
}

// ---- memory ---------------------------------------------------------------------------
//
// Encoders hold many whole frames at once, and SVT-AV1 ignores ffmpeg's -threads: it starts
// threads and frame buffers for every core. Measured with SVT-AV1 1.4 on 64 cores: an 8K clip took
// 24 GiB (1,900 threads); with lp=6 the same clip took 5.5 GiB scaled to 4K, 1080p took 1.2 GiB.
// Eight 8K encodes at once once used up 247 GiB on a machine without swap and froze it. So: video
// is encoded at most 4K, SVT-AV1 gets lp, each file waits until its estimate fits in what the
// system has free (less a reserve), and a watchdog stops the largest encode when memory runs low.

const GiB = 2 ** 30;
const MiB = 2 ** 20;
/** Longest side video is encoded at, even when no limit is set. */
export const VIDEO_MAX_SIDE = 3840;
/** SVT-AV1 `lp`: 1–6 means the same in every version (cores before 2.0, level of parallelism since). */
const SVT_LP_MAX = 6;
/** Two 4K encodes at once are allowed only when the estimate says they fit and neither is this big. */
const HEAVY_PIXELS = 2560 * 1440;
/** A file waits this long for memory while nothing else runs, then fails (retry from the page). */
const WAIT_ALONE_MS = 10 * 60_000;

type MemoryProbe = { available: () => number; total: () => number; rss: (pid: number) => number | null };
const systemMemory: MemoryProbe = {
  // freemem() is MemAvailable on Linux; availableMemory() adds a cgroup limit when there is one.
  available: () => Math.min(freemem(), process.availableMemory?.() ?? Infinity),
  total: () => totalmem(),
  rss: (pid) => {
    try {
      const kb = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1];
      return kb ? Number(kb) * 1024 : null;
    } catch { return null; }
  },
};
let memory: MemoryProbe = systemMemory;
let pollMs = 3000;
let watchMs = 2000;
let waitAloneMs = WAIT_ALONE_MS;

/** Tests: a fake view of memory and faster polling; null puts the real ones back. */
export function setMediaMemoryForTests(probe: Partial<MemoryProbe> | null, timing: { pollMs?: number; watchMs?: number; waitAloneMs?: number } = {}) {
  memory = probe ? { ...systemMemory, ...probe } : systemMemory;
  pollMs = timing.pollMs ?? (probe ? 20 : 3000);
  watchMs = timing.watchMs ?? (probe ? 20 : 2000);
  waitAloneMs = timing.waitAloneMs ?? WAIT_ALONE_MS;
}

/** Kept free for everything else: 15% of memory, between 1 and 8 GiB. */
const reserve = (total: number) => Math.min(8 * GiB, Math.max(1 * GiB, total * 0.15));
/** Below this the watchdog stops an encode: 5% of memory, between 512 MiB and 4 GiB. */
const floor = (total: number) => Math.min(4 * GiB, Math.max(512 * MiB, total * 0.05));

/** The longest side a file is encoded at, or 0 for its own size. */
function maxSideFor(type: MediaKind, o: Pick<CompressOptions, "mode" | "maxSide">) {
  const set = o.mode === "lossy" && o.maxSide > 0 ? o.maxSide : 0;
  if (type !== "video") return type === "image" ? set : 0;
  return set ? Math.min(set, VIDEO_MAX_SIDE) : VIDEO_MAX_SIDE;
}

/** Width and height after scaling the longest side down to `side` (never up). */
function fitted(w: number, h: number, side: number) {
  const k = side && Math.max(w, h) > side ? side / Math.max(w, h) : 1;
  return { w: Math.round(w * k), h: Math.round(h * k) };
}

/**
 * What compressing one file is expected to take at its peak, from the measurements above with
 * some room: decoding costs about 64 bytes a source pixel, encoding about 600 an output pixel.
 * Unknown sizes count as 4K.
 */
export function memoryEstimate(type: MediaKind, size: { width?: number; height?: number }, side: number) {
  if (type === "audio") return 256 * MiB;
  const known = !!(size.width && size.height);
  const w = known ? size.width! : 3840, h = known ? size.height! : 2160;
  if (type === "image") return known ? 256 * MiB + w * h * 24 : 512 * MiB;
  const out = fitted(w, h, side);
  return 512 * MiB + w * h * 64 + out.w * out.h * 600;
}

type Lease = { name: string; need: number; heavy: boolean; alone: boolean; child?: ChildProcess; stoppedFor?: string };
const leases = new Set<Lease>();
let watchdog: ReturnType<typeof setInterval> | null = null;
const fmtGiB = (n: number) => `${(n / GiB).toFixed(1)} GB`;

/** What the admitted encodes are still expected to add: their estimate less what they already use. */
function stillComing() {
  let sum = 0;
  for (const l of leases) sum += Math.max(0, l.need - ((l.child?.pid && memory.rss(l.child.pid)) || 0));
  return sum;
}

/**
 * Wait until this file may start: memory for its estimate is free on top of the reserve and what
 * running encodes will still take, at most one big video at a time, and a file marked `alone`
 * runs by itself. Resolves to null when admitted (release() after), or why it gives up.
 */
async function admit(lease: Lease, slot: { waiting?: boolean }): Promise<string | null> {
  const since = Date.now();
  for (;;) {
    if (stopping) return "已停止";
    const others = [...leases];
    const blocked = (lease.alone && others.length > 0) || others.some((l) => l.alone) || (lease.heavy && others.some((l) => l.heavy));
    if (!blocked) {
      const total = memory.total(), available = memory.available();
      const room = available - reserve(total) - stillComing();
      if (room >= lease.need) {
        leases.add(lease);
        slot.waiting = false;
        watch();
        return null;
      }
      if (!others.length && Date.now() - since > waitAloneMs)
        return `可用内存不够：估计要 ${fmtGiB(lease.need)}，可用 ${fmtGiB(available)}（给其他程序留 ${fmtGiB(reserve(total))}）；把长边上限调小后可以重试`;
    }
    slot.waiting = true;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

function release(lease: Lease) {
  leases.delete(lease);
  if (!leases.size && watchdog) {
    clearInterval(watchdog);
    watchdog = null;
  }
}

/** While encodes run: when free memory falls below the floor, stop the one using the most. */
function watch() {
  if (watchdog) return;
  watchdog = setInterval(() => {
    const total = memory.total(), available = memory.available();
    if (available >= floor(total)) return;
    const live = [...leases].filter((l) => l.child && !l.stoppedFor && l.child.exitCode === null);
    if (!live.length) return;
    const size = (l: Lease) => (l.child?.pid && memory.rss(l.child.pid)) || 0;
    // Without a reading (not Linux), the last one started.
    const worst = live.reduce((a, b) => (size(b) >= size(a) ? b : a));
    const used = size(worst);
    worst.stoppedFor = `压缩时可用内存只剩 ${fmtGiB(available)}，停下了这个文件${used ? `（它占 ${fmtGiB(used)}）` : ""}；把长边上限调小后可以重试`;
    console.warn(`[omem] ${worst.stoppedFor}：${worst.name}`);
    worst.child!.kill("SIGKILL");
  }, watchMs);
  watchdog.unref?.();
}

let svtParams: boolean | null = null;
/** ffmpeg 5.1 and later take -svtav1-params; older ones fail on it. */
function hasSvtParams(ffmpeg: string[]) {
  if (svtParams == null) {
    const r = spawnSync(ffmpeg[0], [...ffmpeg.slice(1), "-hide_banner", "-h", "encoder=libsvtav1"], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    svtParams = String(r.stdout ?? "").includes("svtav1-params");
  }
  return svtParams;
}

// ---- encoding -------------------------------------------------------------------------

/** ffmpeg output arguments and extension for one file, or why it cannot be done. */
export function encodePlan(name: string, type: MediaKind, o: CompressOptions, enc: string[]): { ext: string; codec: string; args: string[] } | string {
  const ext = extname(name).toLowerCase();
  const has = (e: string) => enc.includes(e);
  // AV1 and H.264 in 4:2:0 need even sides, so video is always scaled; it is also never encoded
  // larger than 4K, whatever the limit (an 8K encode takes tens of GB, see maxSideFor).
  const side = maxSideFor(type, o);
  const fit = (even: boolean) => (side
    ? ["-vf", `scale=w='min(iw,${side})':h='min(ih,${side})':force_original_aspect_ratio=decrease${even ? ":force_divisible_by=2" : ""}`]
    : even ? ["-vf", "scale=w='trunc(iw/2)*2':h='trunc(ih/2)*2'"] : []);
  if (type === "image") {
    const anim = ext === ".gif";
    const e = anim ? "libwebp_anim" : "libwebp";
    if (!has(e)) return `ffmpeg 没有 ${e} 编码器`;
    const q = o.mode === "lossless" ? ["-lossless", "1", "-compression_level", "6", "-q:v", "100"] : ["-q:v", String(IMAGE_Q[o.quality]), "-compression_level", "6"];
    return { ext: ".webp", codec: o.mode === "lossless" ? "webp-lossless" : "webp", args: [...fit(false), "-c:v", e, ...q, ...(anim ? ["-loop", "0"] : ["-frames:v", "1"]), "-map_metadata", "-1"] };
  }
  if (type === "video") {
    if (o.mode === "lossless") return "视频没有无损压缩：重新编码一定有损";
    const audio = has("aac") ? ["-c:a", "aac", "-b:a", `${VIDEO_AUDIO_KBPS[o.quality]}k`] : ["-an"];
    const common = ["-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", ...fit(true), "-pix_fmt", "yuv420p", ...audio, "-movflags", "+faststart"];
    if (has("libsvtav1")) return { ext: ".mp4", codec: "av1", args: [...common, "-c:v", "libsvtav1", "-preset", "8", "-crf", String(AV1_CRF[o.quality])] };
    if (has("libx264")) return { ext: ".mp4", codec: "h264", args: [...common, "-c:v", "libx264", "-preset", "slow", "-crf", String(X264_CRF[o.quality])] };
    return "ffmpeg 没有 libsvtav1 或 libx264 编码器";
  }
  if (o.mode === "lossless") return has("flac") ? { ext: ".flac", codec: "flac", args: ["-map", "0:a:0", "-c:a", "flac", "-compression_level", "8"] } : "ffmpeg 没有 flac 编码器";
  const kbps = `${AUDIO_KBPS[o.quality]}k`;
  if (has("libopus")) return { ext: ".ogg", codec: "opus", args: ["-map", "0:a:0", "-c:a", "libopus", "-b:a", kbps, "-vbr", "on"] };
  if (has("aac")) return { ext: ".m4a", codec: "aac", args: ["-map", "0:a:0", "-c:a", "aac", "-b:a", kbps, "-movflags", "+faststart"] };
  return "ffmpeg 没有 libopus 或 aac 编码器";
}

let job: MediaJob | null = null;
const children = new Set<ChildProcess>();
let stopping = false;

const quick = new Set<AbortController>();

/** Run a tool and collect its output; `onLine` sees stdout lines as they come (ffmpeg -progress). */
function runTool(cmd: string[], args: string[], onLine?: (line: string) => void, onSpawn?: (p: ChildProcess) => void): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // A run nobody watches (ffprobe, an image) is started by the spawner helper, off the service's main
  // thread; encodes whose progress and memory are watched need their own process handle.
  if (!onLine && !onSpawn) return runQuick(cmd, args);
  return new Promise((ok) => {
    const p = spawn(cmd[0], [...cmd.slice(1), ...args], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    children.add(p);
    onSpawn?.(p);
    if (p.pid) try { setPriority(p.pid, 15); } catch { /* not permitted here */ }
    let stdout = "", stderr = "", buf = "";
    p.stdout!.on("data", (d: Buffer) => {
      const s = d.toString();
      if (stdout.length < 1_000_000) stdout += s;
      if (!onLine) return;
      buf += s;
      const lines = buf.split("\n");
      buf = lines.pop()!;
      for (const l of lines) onLine(l.trim());
    });
    p.stderr!.on("data", (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4000); });
    p.on("error", (e) => { stderr += e.message; });
    p.on("close", (code) => { children.delete(p); ok({ code, stdout, stderr }); });
  });
}

async function runQuick(cmd: string[], args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const stop = new AbortController();
  quick.add(stop);
  try {
    const r = await execFileAsync(cmd[0], [...cmd.slice(1), ...args], { windowsHide: true, maxBuffer: 64 * 1024 * 1024, signal: stop.signal, priority: 15 });
    return { code: 0, stdout: r.stdout, stderr: r.stderr.slice(-4000) };
  } catch (e) {
    const err = e as ExecError;
    const stderr = typeof err.stderr === "string" ? err.stderr : "";
    // A command that could not start says why in stderr, as the spawn path does.
    return { code: typeof err.code === "number" ? err.code : null, stdout: typeof err.stdout === "string" ? err.stdout : "", stderr: (typeof err.code === "number" || err.signal ? stderr : stderr + err.message).slice(-4000) };
  } finally {
    quick.delete(stop);
  }
}

async function probeDuration(path: string): Promise<number | null> {
  return (await probeMedia(path)).duration ?? null;
}

/** Duration and the first video stream's size, as far as ffprobe can tell. */
async function probeMedia(path: string): Promise<{ duration?: number; width?: number; height?: number }> {
  const cmd = toolCommand("ffprobe");
  if (!cmd) return {};
  const r = await runTool(cmd, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", path]);
  if (r.code !== 0) return {};
  try {
    const j = JSON.parse(r.stdout) as { streams?: { width?: number; height?: number }[]; format?: { duration?: string } };
    const n = Number.parseFloat(j.format?.duration ?? "");
    const s = j.streams?.[0];
    return { duration: Number.isFinite(n) ? n : undefined, width: s?.width || undefined, height: s?.height || undefined };
  } catch {
    return {};
  }
}

function hashFile(path: string): Promise<string> {
  return new Promise((ok, fail) => {
    const h = createHash("sha256");
    createReadStream(path).on("data", (d) => h.update(d)).on("error", fail).on("end", () => ok(h.digest("hex")));
  });
}

const lastError = (stderr: string) => stderr.trim().split("\n").filter((l) => !/already installed/.test(l)).pop()?.slice(0, 300) || "ffmpeg 失败";

type VariantRecord = Omit<Result, "name" | "type" | "from" | "status"> & { status: Result["status"] | "pending" };

/** Write the outcome for one file to file_variants. */
async function recordVariant<R extends VariantRecord>(app: App, c: Candidate, o: CompressOptions, r: R, codec = "") {
  await run(app.db, `insert or replace into file_variants(original, status, file, mode, quality, codec, original_bytes, bytes, error, created_at) values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    c.name, r.status, r.file ?? null, o.mode, o.mode === "lossy" ? o.quality : "", codec, c.bytes, r.to ?? null, r.error ?? null, new Date().toISOString());
  return { name: c.name, type: c.type, from: c.bytes, ...r } as Result;
}

/** Compress one stored file; records the outcome in file_variants. */
async function compressOne(app: App, c: Candidate, o: CompressOptions, enc: string[], tmpDir: string, slot: MediaJob["running"][number], alone = false): Promise<Result> {
  const record = <R extends VariantRecord>(r: R, codec = "") => recordVariant(app, c, o, r, codec);
  const plan = encodePlan(c.name, c.type, o, enc);
  if (typeof plan === "string") return record({ status: "failed", error: plan });
  const ffmpeg = toolCommand("ffmpeg");
  if (!ffmpeg) throw new Error("找不到 ffmpeg");
  const input = join(app.filesDir, c.name);
  const tmp = join(tmpDir, `${c.name}${plan.ext}`);
  let lease: Lease | null = null;
  try {
    const probed = await probeMedia(input);
    const duration = c.type === "image" ? null : probed.duration ?? null;
    const side = maxSideFor(c.type, o);
    const out = probed.width && probed.height ? fitted(probed.width, probed.height, side) : null;
    lease = { name: c.name, need: memoryEstimate(c.type, probed, side), heavy: c.type === "video" && (!out || out.w * out.h > HEAVY_PIXELS), alone };
    const refused = await admit(lease, slot);
    if (refused) {
      lease = null;
      if (stopping) return { name: c.name, type: c.type, from: c.bytes, status: "failed", error: "已停止" };
      return await record({ status: "failed", error: refused }, plan.codec);
    }
    // Several run at once: each gets its share of the cores rather than all of them.
    const threads = Math.max(1, Math.floor(cpus().length / concurrency(app)));
    // SVT-AV1 does not take -threads; lp bounds its threads and with them its frame buffers.
    const svt = plan.codec === "av1" && hasSvtParams(ffmpeg) ? ["-svtav1-params", `lp=${Math.min(threads, SVT_LP_MAX)}`] : [];
    const held = lease;
    const r = await runTool(ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", input, ...plan.args, ...svt, "-threads", String(threads), "-progress", "pipe:1", "-nostats", tmp], (line) => {
      const us = /^out_time_us=(\d+)/.exec(line)?.[1];
      if (us && duration) slot.progress = Math.min(1, Number(us) / 1e6 / duration);
    }, (p) => { held.child = p; });
    if (stopping) return { name: c.name, type: c.type, from: c.bytes, status: "failed", error: "已停止" };
    if (held.stoppedFor) return await record({ status: "failed", error: held.stoppedFor }, plan.codec);
    if (r.code !== 0 || !existsSync(tmp)) return await record({ status: "failed", error: lastError(r.stderr) }, plan.codec);
    const size = statSync(tmp).size;
    if (!size) return await record({ status: "failed", error: "输出为空" }, plan.codec);
    // A copy that is cut short (a broken input stream) is not a replacement.
    if (duration) {
      const got = await probeDuration(tmp);
      if (got == null || Math.abs(got - duration) > Math.max(1, duration * 0.02)) return await record({ status: "failed", error: `时长不符：原 ${duration.toFixed(1)} 秒，压缩后 ${got?.toFixed(1) ?? "?"} 秒` }, plan.codec);
    }
    if (size > c.bytes * SAVE_RATIO) return await record({ status: "kept", to: size, error: "压缩后没有小 10% 以上，保留原文件" }, plan.codec);
    const file = `${(await hashFile(tmp)).slice(0, 16)}${plan.ext}`;
    const target = join(app.filesDir, file);
    // 'pending' first: a crash between the rename and 'done' leaves a row that cleanPending undoes.
    if (existsSync(target)) rmSync(tmp, { force: true });
    else {
      await record({ status: "pending", file, to: size }, plan.codec);
      renameSync(tmp, target);
    }
    const result = await record({ status: "done", file, to: size }, plan.codec);
    // A file that cannot be removed right now (open elsewhere) stays; "删除这些材料" gets it later.
    if (o.deleteOriginals) try { unlinkSync(input); } catch { /* kept */ }
    return result;
  } finally {
    if (lease) release(lease);
    rmSync(tmp, { force: true });
  }
}

/**
 * One image outside the stored files (a run's screenshot, agents/artifacts.ts), with the automatic
 * compression settings (media.auto) when they are on and cover images: the compressed copy next to
 * it, or null when nothing is to be done (off, too small, no ffmpeg, not 10% smaller, failed).
 */
export async function compressImageFile(app: App, input: string): Promise<{ file: string; ext: string } | null> {
  const a = app.config.media?.auto;
  if (!a?.enabled || !a.types.includes("image")) return null;
  const st = statSync(input, { throwIfNoEntry: false });
  if (!st?.isFile() || st.size < a.minBytes || !eligible(input, "image", a.mode)) return null;
  const ffmpeg = toolCommand("ffmpeg");
  if (!ffmpeg) return null;
  const o: CompressOptions = { types: a.types, mode: a.mode, quality: a.quality, maxSide: a.maxSide, minBytes: a.minBytes, deleteOriginals: a.deleteOriginals, limit: 0 };
  const plan = encodePlan(input, "image", o, ffmpegEncoders());
  if (typeof plan === "string") return null;
  const out = `${input}.compressed${plan.ext}`;
  try {
    const r = await runTool(ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-i", input, ...plan.args, out]);
    const size = r.code === 0 ? statSync(out, { throwIfNoEntry: false })?.size ?? 0 : 0;
    if (!size || size > st.size * SAVE_RATIO) {
      rmSync(out, { force: true });
      return null;
    }
    return { file: out, ext: plan.ext };
  } catch {
    rmSync(out, { force: true });
    return null;
  }
}

const concurrency = (app: App) => Math.max(1, Math.min(app.config.media?.concurrency ?? 2, cpus().length * 2));

/** Copies renamed into files/ by a run that did not get to record them as done. */
async function cleanPending(app: App) {
  for (const r of await all<Variant>(app.db, "select original, file from file_variants where status = 'pending'")) {
    if (r.file) rmSync(join(app.filesDir, r.file), { force: true });
    await run(app.db, "delete from file_variants where original = ?", r.original);
  }
}

const save = (app: App, state: MediaJob) => run(app.db, "insert or replace into kv(key, value) values(?, ?)", LAST, JSON.stringify(state));
const autoSince = async (app: App) => Number((await one<{ value: string }>(app.db, "select value from kv where key = ?", AUTO_SINCE))?.value ?? 0);

async function savedJob(app: App): Promise<MediaJob | null> {
  const raw = (await one<{ value: string }>(app.db, "select value from kv where key = ?", LAST))?.value;
  return raw ? JSON.parse(raw) as MediaJob : null;
}

/** The running job, or the last one (kept in kv across restarts). */
export async function mediaJobState(app: App): Promise<MediaJob | null> {
  if (job) return job;
  const saved = await savedJob(app);
  // Saved by a process that is gone (or before jobs ran several at once): nothing is running.
  return saved && { ...saved, running: [] };
}

export function stopMediaJob() {
  if (!job || job.finishedAt) return false;
  stopping = true;
  for (const p of children) p.kill();
  for (const c of quick) c.abort();
  return true;
}

/** Start compressing in the background; refuses while a job runs or ffmpeg is missing. */
export async function startMediaJob(app: App, o: CompressOptions) {
  if (job && !job.finishedAt) throw new Error("已有压缩在进行");
  if (!toolCommand("ffmpeg")) throw new Error("还没有安装 ffmpeg");
  await cleanPending(app);
  let list = await candidates(app, o);
  if (o.limit > 0) list = list.slice(0, o.limit);
  if (job && !job.finishedAt) throw new Error("已有压缩在进行");
  return runJob(app, o, list);
}

/**
 * Carry on with the last job: on startup when it was cut off (saved without finishedAt), from
 * the page after it was stopped (`stopped`). Files it finished are skipped by candidates(); a
 * trial run does only what is left of its limit.
 */
export async function resumeMediaJob(app: App, opts: { stopped?: boolean } = {}) {
  if (job && !job.finishedAt) return null;
  const last = await mediaJobState(app);
  if (!last || (last.finishedAt && !(opts.stopped && last.stopped))) return null;
  if (!toolCommand("ffmpeg")) {
    if (!last.finishedAt) await save(app, { ...last, finishedAt: new Date().toISOString(), error: "服务重启后找不到 ffmpeg，没有继续" });
    return null;
  }
  await cleanPending(app);
  const handled = last.done + last.kept + last.failed;
  let list = await candidates(app, last.options, last.auto ? await autoSince(app) : 0);
  if (last.options.limit > 0) list = list.slice(0, Math.max(0, last.options.limit - handled));
  // Cut off (not stopped by hand): what was being compressed then may be what brought the machine
  // down. It goes last and runs by itself; cut off a second time while on it, it is given up.
  const interrupted = { ...last.interrupted };
  if (!last.finishedAt) for (const r of (await savedJob(app))?.running ?? []) interrupted[r.name] = (interrupted[r.name] ?? 0) + 1;
  const prev: MediaJob = { ...last, interrupted };
  for (const c of list.filter((c) => (interrupted[c.name] ?? 0) >= 2)) {
    const r = await recordVariant(app, c, last.options, { status: "failed", error: "服务两次在压它的时候中断，不再自动压；勾“重试之前失败的”可以再试" });
    prev.failed++;
    prev.processedBytes += c.bytes;
    prev.recent = [r, ...prev.recent].slice(0, 30);
  }
  list = list.filter((c) => (interrupted[c.name] ?? 0) < 2);
  const alone = new Set(list.filter((c) => interrupted[c.name]).map((c) => c.name));
  list = [...list.filter((c) => !alone.has(c.name)), ...list.filter((c) => alone.has(c.name))];
  return runJob(app, last.options, list, prev, false, alone);
}

async function runJob(app: App, o: CompressOptions, list: Candidate[], prev?: MediaJob, auto = false, alone = new Set<string>()): Promise<MediaJob> {
  const enc = ffmpegEncoders();
  stopping = false;
  const state: MediaJob = prev
    ? {
        ...prev, finishedAt: null, stopped: false, error: null, running: [], resumed: (prev.resumed ?? 0) + 1,
        total: prev.done + prev.kept + prev.failed + list.length, totalBytes: prev.processedBytes + list.reduce((s, c) => s + c.bytes, 0),
      }
    : {
        options: o, startedAt: new Date().toISOString(), finishedAt: null, stopped: false, error: null,
        total: list.length, totalBytes: list.reduce((s, c) => s + c.bytes, 0),
        done: 0, kept: 0, failed: 0, processedBytes: 0, savedBytes: 0, running: [], recent: [], auto,
      };
  job = state;
  await save(app, state);
  const tmpDir = join(app.filesDir, ".compressing");
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  let next = 0;
  const finish = async () => {
    rmSync(tmpDir, { recursive: true, force: true });
    state.stopped = stopping;
    state.finishedAt = new Date().toISOString();
    await save(app, state);
    job = null;
    // What was stored meanwhile is looked at on the next auto tick: the names were kept (stored-files.ts).
  };
  const work = async (c: Candidate) => {
    const slot = { ...c, progress: 0 };
    state.running.push(slot);
    try {
      const r = await dbTurn(() => compressOne(app, c, o, enc, tmpDir, slot, alone.has(c.name)));
      if (stopping) return;
      state[r.status === "done" ? "done" : r.status === "kept" ? "kept" : "failed"]++;
      state.processedBytes += c.bytes;
      if (r.status === "done") state.savedBytes += c.bytes - (r.to ?? 0);
      state.recent = [r, ...state.recent].slice(0, 30);
    } finally {
      state.running = state.running.filter((s) => s !== slot);
    }
  };
  // Up to `media.concurrency` at once, read on every refill so a change applies to this job.
  const fill = async () => {
    if (state.finishedAt) return;
    while (!stopping && !state.error && next < list.length && state.running.length < concurrency(app)) {
      const c = list[next++];
      // Something else (a pull, a second device) may have removed or compressed it meanwhile.
      if (!existsSync(join(app.filesDir, c.name))) continue;
      void work(c)
        .catch((e) => { state.error = (e as Error).message; })
        .finally(() => dbAfter(async () => {
          await save(app, state);
          await fill();
        }));
    }
    if (!state.running.length) await finish();
  };
  await fill();
  return state;
}

/**
 * media.auto, every minute: compress what keepOriginal stored since auto was turned on (files
 * already there are left to a job started by hand). Waits while ffmpeg is missing or a job runs.
 */
export async function tickAutoCompress(app: App) {
  const a = app.config.media?.auto;
  if (!a?.enabled) {
    await run(app.db, "delete from kv where key = ?", AUTO_SINCE);
    return null;
  }
  let since = await autoSince(app);
  if (!since) {
    since = Date.now();
    await run(app.db, "insert or replace into kv(key, value) values(?, ?)", AUTO_SINCE, String(since));
  }
  if ((job && !job.finishedAt) || !ffmpegStatus().ffmpeg.installed) return null;
  const added = takeStoredFileAdded();
  if (!added) return null;
  const o: CompressOptions = { types: a.types, mode: a.mode, quality: a.quality, maxSide: a.maxSide, minBytes: a.minBytes, deleteOriginals: a.deleteOriginals, limit: 0 };
  await cleanPending(app);
  const list = await candidates(app, o, since, added.all ? undefined : added.names);
  return list.length && !(job && !job.finishedAt) ? await runJob(app, o, list, undefined, true) : null;
}

/** Delete originals that already have a compressed copy (compressed with "keep originals"). */
export async function deleteCompressedOriginals(app: App) {
  if (job && !job.finishedAt) throw new Error("压缩进行中，结束后再删");
  let files = 0, bytes = 0;
  for (const r of await all<Variant>(app.db, "select original, file from file_variants where status = 'done'")) {
    const path = join(app.filesDir, r.original);
    if (!r.file || !existsSync(join(app.filesDir, r.file)) || !existsSync(path)) continue;
    bytes += statSync(path).size;
    unlinkSync(path);
    files++;
  }
  return { files, bytes };
}
