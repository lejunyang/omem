import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { join } from "node:path";
import { getHeapStatistics } from "node:v8";
import type { App } from "../../../core/app.ts";

/**
 * Where the service's V8 heap goes, while `diag.heapSampling` is on. The heap has climbed from
 * about 1 GB to the 4 GB limit over several hours and crashed the process; a full heap snapshot
 * would stop the service for a minute, so this uses V8's sampling heap profiler instead: a few
 * percent of CPU, in process through node:inspector (no debugging port), started again by every
 * process that starts with the setting on.
 *
 * What is kept, under `<home>/cache/heap-sampling`:
 * - `abnormal/`: once the heap passes ABNORMAL_MB, a profile on every further STEP_MB and one when
 *   it is about to hit the limit. Never deleted here: they are what a leak is found from.
 * - `routine/`: one every ROUTINE_MS while the setting is on, the latest ROUTINE_KEEP kept, to
 *   compare with.
 * Each profile is `<time>-pid<pid>-heap<MB>.heapprofile` (open it in Chrome DevTools → Memory) with
 * a `.txt` beside it listing the allocation sites that hold the most.
 */

const CHECK_MS = 60_000;
const ROUTINE_MS = 2 * 3600_000;
const ROUTINE_KEEP = 12;
/** Normal peaks are 0.5–1.7 GB. */
const ABNORMAL_MB = 2048;
const STEP_MB = 512;
/** Share of the heap limit at which one more profile is taken, whatever the step. */
const NEAR_LIMIT = 0.85;
/** Per process: enough for one climb from ABNORMAL_MB to the limit. */
const ABNORMAL_MAX = 10;

type Node = { callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; selfSize: number; children: Node[] };
type Profile = { head: Node };

type State = {
  session: Session | null;
  starting: Promise<void> | null;
  lastRoutine: number;
  /** Heap (MB) at the last abnormal profile; 0 before the first. */
  lastAbnormalMb: number;
  abnormal: number;
  nearLimitTaken: boolean;
};
const state: State = { session: null, starting: null, lastRoutine: 0, lastAbnormalMb: 0, abnormal: 0, nearLimitTaken: false };
let timer: ReturnType<typeof setInterval> | null = null;

const mb = (n: number) => Math.round(n / 2 ** 20);
const dirOf = (app: App, kind: "abnormal" | "routine") => join(app.home, "cache", "heap-sampling", kind);

/** Check every minute; starts and stops sampling with `diag.heapSampling`. */
export function startHeapSampling(app: App) {
  if (timer) return;
  timer = setInterval(() => { void heapSamplingTick(app).catch((e) => console.warn("[omem] 堆采样出错：", (e as Error).message)); }, CHECK_MS);
  timer.unref();
  void heapSamplingTick(app).catch((e) => console.warn("[omem] 堆采样出错：", (e as Error).message));
}

async function ensureSession(now: number) {
  if (state.session) return state.session;
  state.starting ??= (async () => {
    const s = new Session();
    s.connect();
    await s.post("HeapProfiler.enable");
    // Default interval (32 KB); live objects only, which is what a leak shows as.
    await s.post("HeapProfiler.startSampling", { samplingInterval: 32_768 });
    state.session = s;
    state.lastRoutine = now;
    console.log("[omem] 开始堆采样（diag.heapSampling）");
  })().finally(() => { state.starting = null; });
  await state.starting;
  return state.session!;
}

async function stopSession() {
  const s = state.session;
  if (!s) return;
  state.session = null;
  try { await s.post("HeapProfiler.stopSampling"); } catch { /* already gone */ }
  s.disconnect();
  console.log("[omem] 停止堆采样");
}

/**
 * One check. `heapUsedBytes` and `now` are for tests. Returns the file written, if any.
 */
export async function heapSamplingTick(app: App, heapUsedBytes = process.memoryUsage().heapUsed, now = Date.now()): Promise<string | null> {
  if (!app.config.diag?.heapSampling) {
    await stopSession();
    return null;
  }
  const session = await ensureSession(now);
  const heapMb = mb(heapUsedBytes);
  const limitMb = mb(getHeapStatistics().heap_size_limit);
  let kind: "abnormal" | "routine" | null = null;
  let why = "";
  if (state.abnormal < ABNORMAL_MAX) {
    if (!state.nearLimitTaken && heapMb >= limitMb * NEAR_LIMIT) {
      state.nearLimitTaken = true;
      kind = "abnormal"; why = `接近上限（${limitMb} MB 的 ${Math.round(NEAR_LIMIT * 100)}%）`;
    } else if (heapMb >= ABNORMAL_MB && heapMb >= (state.lastAbnormalMb ? state.lastAbnormalMb + STEP_MB : ABNORMAL_MB)) {
      kind = "abnormal"; why = state.lastAbnormalMb ? `比上一份异常采样又涨了 ${heapMb - state.lastAbnormalMb} MB` : `超过 ${ABNORMAL_MB} MB`;
    }
  }
  if (!kind && now - state.lastRoutine >= ROUTINE_MS) { kind = "routine"; why = "定时"; }
  if (!kind) return null;

  const { profile } = await session.post("HeapProfiler.getSamplingProfile") as unknown as { profile: Profile };
  const dir = dirOf(app, kind);
  mkdirSync(dir, { recursive: true });
  const base = `${new Date(now).toISOString().replace(/[:.]/g, "-")}-pid${process.pid}-heap${heapMb}`;
  const file = join(dir, `${base}.heapprofile`);
  writeFileSync(file, JSON.stringify(profile));
  writeFileSync(join(dir, `${base}.txt`), summarize(profile, { heapMb, limitMb, why, at: new Date(now).toISOString() }));
  if (kind === "abnormal") {
    state.abnormal++;
    state.lastAbnormalMb = Math.max(state.lastAbnormalMb, heapMb);
    console.warn(`[omem] 堆用到 ${heapMb} MB（${why}），采样存在 ${file}`);
  } else {
    state.lastRoutine = now;
    prune(dir, ROUTINE_KEEP);
  }
  return file;
}

/** Keep the newest `keep` profiles (names start with the time) and their summaries. */
function prune(dir: string, keep: number) {
  const bases = readdirSync(dir).filter((n) => n.endsWith(".heapprofile")).sort().map((n) => n.slice(0, -".heapprofile".length));
  for (const b of bases.slice(0, Math.max(0, bases.length - keep))) {
    rmSync(join(dir, `${b}.heapprofile`), { force: true });
    rmSync(join(dir, `${b}.txt`), { force: true });
  }
}

/**
 * The allocation sites holding the most sampled live memory, with the nearest callers, and the
 * same summed by file: enough to see what grows without opening DevTools.
 */
export function summarize(profile: Profile, meta: { heapMb: number; limitMb: number; why: string; at: string }) {
  const sites = new Map<string, { bytes: number; stacks: Map<string, number> }>();
  const files = new Map<string, number>();
  const frame = (n: Node) => {
    const f = n.callFrame;
    const where = f.url ? `${f.url.replace(/^file:\/\/.*?\/(dist|src|node_modules)\//, "$1/")}:${f.lineNumber + 1}` : "(native)";
    return `${f.functionName || "(anonymous)"} ${where}`;
  };
  let total = 0;
  const walk = (n: Node, path: string[]) => {
    const here = frame(n);
    if (n.selfSize) {
      total += n.selfSize;
      const s = sites.get(here) ?? { bytes: 0, stacks: new Map() };
      s.bytes += n.selfSize;
      const stack = path.slice(-4).reverse().join(" ← ");
      s.stacks.set(stack, (s.stacks.get(stack) ?? 0) + n.selfSize);
      sites.set(here, s);
      const file = n.callFrame.url ? here.replace(/:\d+$/, "").replace(/^\S+ /, "") : "(native)";
      files.set(file, (files.get(file) ?? 0) + n.selfSize);
    }
    for (const c of n.children) walk(c, [...path, here]);
  };
  walk(profile.head, []);
  const fmt = (n: number) => `${(n / 2 ** 20).toFixed(1)} MB`;
  const lines = [
    `时间 ${meta.at}　堆 ${meta.heapMb} MB / 上限 ${meta.limitMb} MB　原因：${meta.why}`,
    `采样到的存活对象合计 ${fmt(total)}（按 32 KB 采样估算）`,
    "",
    "## 按文件",
    ...[...files].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([f, b]) => `${fmt(b).padStart(10)}  ${f}`),
    "",
    "## 按分配位置（附最常见的调用方）",
  ];
  for (const [site, s] of [...sites].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 40)) {
    lines.push(`${fmt(s.bytes).padStart(10)}  ${site}`);
    for (const [stack, b] of [...s.stacks].sort((a, b) => b[1] - a[1]).slice(0, 2)) if (stack) lines.push(`${"".padStart(12)}${fmt(b)} ← ${stack}`);
  }
  return lines.join("\n") + "\n";
}

/** Tests: forget the per-process counts and stop sampling. */
export async function resetHeapSamplingForTests() {
  await stopSession();
  if (timer) clearInterval(timer);
  timer = null;
  Object.assign(state, { lastRoutine: 0, lastAbnormalMb: 0, abnormal: 0, nearLimitTaken: false });
}
