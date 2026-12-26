import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../../core/app.ts";
import { toolCommand } from "../../core/tools.ts";

/**
 * The local injection judge, started by omem when it is needed and stopped
 * when it has been idle for a while. Two processes, both on loopback ports
 * picked at start:
 *
 * - llama-server runs the StartLux-Decision GGUF weights (osdk's
 *   conda:llama.cpp, or one on PATH). `--cache-ram 0 -ctxcp 0` keeps memory
 *   flat; without them the prompt cache grows until the process is killed.
 * - the model's own `startlux_decision.gguf_server` (shipped next to the
 *   weights) renders prompts and reads the option probabilities. Its Python
 *   dependencies come from scripts/startlux (uv, locked).
 *
 * Nobody has to keep these running: the first check starts them (about
 * 10–30 s), later checks reuse them, and they exit after `idleMs` without
 * requests or when omem exits.
 */
export function judgeProject(moduleUrl = import.meta.url) {
  // The project stays at the package root for both src/ and dist/src/.
  for (const prefix of ["../../../", "../../../../"]) {
    const dir = fileURLToPath(new URL(`${prefix}scripts/startlux`, moduleUrl));
    if (existsSync(join(dir, "pyproject.toml"))) return dir;
  }
  return null;
}

export function judgeModelFile(dir: string) {
  const f = existsSync(dir) ? readdirSync(dir).find((n) => n.endsWith(".gguf")) : undefined;
  return f ? join(dir, f) : null;
}

type Running = { url: string; procs: ChildProcess[]; idle?: NodeJS.Timeout };
let current: Running | null = null;
let starting: Promise<string> | null = null;
let lastError = "";

export function judgeStatus() {
  return { running: !!current, url: current?.url ?? null, lastError };
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => res(port));
    });
  });
}

async function waitHealthy(url: string, procs: ChildProcess[], ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (procs.some((p) => p.exitCode !== null)) throw new Error("判官进程启动后退出");
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("判官服务启动超时");
}

function launch(cmd: string[], args: string[], cwd: string, tail: { text: string }) {
  // Own process group: `osdk exec` and `uv run` start the real server as a grandchild, and stopping must reach it.
  const p = spawn(cmd[0], [...cmd.slice(1), ...args], { cwd, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
  p.stderr?.on("data", (d) => (tail.text = (tail.text + d).slice(-1500)));
  p.on("error", (e) => (tail.text += `\n${e.message}`));
  return p;
}

function kill(p: ChildProcess) {
  if (p.exitCode !== null || !p.pid) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(p.pid), "/t", "/f"], { windowsHide: true });
    else process.kill(-p.pid, "SIGTERM");
  } catch {
    p.kill();
  }
}

export function stopJudge() {
  const r = current;
  current = null;
  if (!r) return;
  clearTimeout(r.idle);
  for (const p of r.procs) kill(p);
}
process.once("exit", stopJudge);
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.once(sig, () => {
    stopJudge();
    // Keep the default behaviour (exit) when nobody else handles the signal.
    if (process.listenerCount(sig) === 0) process.exit(128 + (sig === "SIGINT" ? 2 : 15));
  });

async function start(app: App): Promise<string> {
  const dir = app.config.guard.modelDir;
  if (!dir) throw new Error("本机模型还没装，在这台机器上运行 omem setup guard");
  const gguf = judgeModelFile(dir);
  if (!gguf) throw new Error(`${dir} 里没有 .gguf 文件`);
  const llama = toolCommand("llama-server");
  if (!llama) throw new Error("找不到 llama-server（运行 omem setup guard，会经 osdk 安装）");
  const uv = toolCommand("uv");
  const project = judgeProject();
  if (!uv || !project) throw new Error("找不到 uv 或判官的 Python 项目（运行 omem setup guard）");
  const [lp, sp] = [await freePort(), await freePort()];
  const tail = { text: "" };
  const procs: ChildProcess[] = [];
  try {
    procs.push(launch(llama, ["-m", gguf, "-c", "8192", "--parallel", "1", "--cache-ram", "0", "-ctxcp", "0", "--host", "127.0.0.1", "--port", String(lp)], dir, tail));
    await waitHealthy(`http://127.0.0.1:${lp}/health`, procs, 120_000);
    procs.push(
      launch(uv, ["run", "--project", project, "--frozen", "--quiet", "python", "-m", "startlux_decision.gguf_server", "--model-dir", ".", "--llama", `http://127.0.0.1:${lp}`, "--port", String(sp), "--workers", "2"], dir, tail),
    );
    // First run of the Python side may install torch/transformers through uv.
    await waitHealthy(`http://127.0.0.1:${sp}/`, procs, 15 * 60_000);
  } catch (e) {
    for (const p of procs) kill(p);
    throw new Error(`${(e as Error).message}${tail.text ? `：${tail.text.trim().split("\n").slice(-3).join(" / ")}` : ""}`);
  }
  current = { url: `http://127.0.0.1:${sp}`, procs };
  for (const p of procs) p.once("exit", () => current?.procs.includes(p) && stopJudge());
  return current.url;
}

/** 起不来时隔这么久再试，不让每条材料都等一遍启动。 */
const RETRY_MS = 5 * 60_000;
let retryAt = 0;
let fixed: string | null = null;
/** 测试里用假服务代替。 */
export function setJudgeUrlForTests(url: string | null) {
  fixed = url;
}

/** 本机模型的地址，没起来就先起。`signal` 只管等多久，启动不会因此中断，下次直接用。 */
export async function judgeUrl(app: App, signal?: AbortSignal): Promise<string> {
  if (fixed) return fixed;
  if (current) {
    clearTimeout(current.idle);
    return current.url;
  }
  if (!starting) {
    if (Date.now() < retryAt) throw new Error(lastError);
    starting = start(app).then((url) => {
      lastError = "";
      // 等它的人可能已经走了，没人用也要到点关掉。
      judgeDone(app);
      return url;
    }, (e) => {
      lastError = (e as Error).message;
      retryAt = Date.now() + RETRY_MS;
      throw e;
    }).finally(() => (starting = null));
  }
  if (!signal) return starting;
  // 没人等了也不能变成没接住的错误。
  starting.catch(() => {});
  return Promise.race([starting, new Promise<never>((_, reject) => {
    const stop = () => reject(new Error("本机模型还在启动，这次先不等"));
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  })]);
}

/** Call after a request so the processes go away when nobody needs them. */
export function judgeDone(app: App) {
  if (!current) return;
  clearTimeout(current.idle);
  current.idle = setTimeout(stopJudge, app.config.guard.idleMs);
  current.idle.unref();
}
