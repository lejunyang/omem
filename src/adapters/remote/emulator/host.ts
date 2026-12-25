import { dbTurn, dbLater } from "../../../core/db.ts";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { resolveCommand } from "../../../kernel/agent/host/spawn.ts";
import { base, phones, stop, type Phone } from "./sessions.ts";

export function chromium() {
  const candidates = process.env.OMEM_EMULATOR_CHROME ? [process.env.OMEM_EMULATOR_CHROME] : [
    "chromium", "google-chrome", "chromium-browser", "google-chrome-stable", "msedge", "microsoft-edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ...[process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].flatMap(path => path
      ? [join(path, "Google/Chrome/Application/chrome.exe"), join(path, "Microsoft/Edge/Application/msedge.exe")] : []),
  ];
  for (const name of candidates) {
    const match = resolveCommand(name);
    if (match && !match.prefix.length) return match.file;
  }
}

export async function launchHosted(app: App, p: Phone) {
  const bin = chromium();
  if (!bin) throw new HttpError(409, "服务端需要 Chrome 或 Chromium，可通过 OMEM_EMULATOR_CHROME 指定程序路径");
  const origin = new URL(app.baseUrl);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))
    throw new HttpError(409, "服务端模拟器需要 omem 能从本机回环地址访问");
  const dir = join(app.home, "remote", "wasmdroid", "profiles", p.scope);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!phones(app).has(p.id)) throw new HttpError(409, "模拟器已停止");
  // No debugging endpoint. A one-use key bootstraps only this phone's HttpOnly cookie.
  const child = spawn(bin, [
    "--user-data-dir=" + dir, "--headless=new", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-background-timer-throttling", "--disable-renderer-backgrounding",
    "--ignore-gpu-blocklist", "--window-size=1400,960",
    origin.origin + base(p) + "?launch=" + p.ticket,
  ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  // A spawned process can exit before it has opened the phone. Never forward raw diagnostics
  // (which can contain the ticket or a local path) to the web client.
  let failure = "无法启动服务端的 Chromium，请检查程序路径、运行权限和资料目录";
  child.stderr.on("data", (chunk: Buffer) => {
    if (chunk.includes("Socket path too long")) failure = "Chromium 的套接字路径过长，请给服务端设置更短的临时目录 TMPDIR";
    if (chunk.includes("ProcessSingleton")) failure = "模拟器资料仍被占用，请等上一次 Chromium 退出后再试";
  });
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(() => finish("Chromium 没有连上模拟器，请检查服务端回环地址和 WebSocket"), 45000);
    function finish(problem?: string) {
      if (!p.onConnect) return;
      clearTimeout(timer);
      p.onConnect = undefined;
      if (problem) fail(new HttpError(409, problem));
      else ok();
    }
    p.onConnect = () => finish();
    p.shutdown = () => {
      finish(failure);
      if (child.exitCode == null && !child.killed) child.kill();
    };
    child.once("error", () => finish(failure));
    child.once("exit", () => dbLater(() => stop(app, p)));
  });
}
