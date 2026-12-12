import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { App } from "../../core/app.ts";

export function tail(file: string, lines: number) {
  if (!existsSync(file)) return "";
  const size = statSync(file).size;
  const buf = readFileSync(file);
  const text = buf.subarray(Math.max(0, size - 2_000_000)).toString("utf8");
  return text.split("\n").slice(-lines).join("\n");
}

export function sh(cmd: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // .cmd shims (pnpm, npm) need a shell on Windows; an absolute path (node itself) must not
  // go through one, since it may contain spaces.
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, shell: process.platform === "win32" && !isAbsolute(cmd), stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let stopped = false;
    let failedToStart = false;
    const stop = () => { stopped = true; child.kill(); };
    const collect = (chunks: Buffer[], chunk: Buffer) => {
      // spawnSync's limit covers both output streams; keep the chunk that crosses it.
      if (stopped) return;
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > 50_000_000 && !stopped) stop();
    };
    child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
    const timer = timeoutMs > 0 ? setTimeout(stop, timeoutMs) : undefined;
    child.on("error", () => { failedToStart = true; stopped = true; });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: failedToStart ? null : code, stdout: Buffer.concat(stdout).toString("utf8").slice(-200_000), stderr: Buffer.concat(stderr).toString("utf8").slice(-50_000) });
    });
  });
}

/** The public npm registry omem installs from (osdk.toml `[registries.npm] default`); null when it is not there. */
export function publicNpmRegistry(root: string): string | null {
  try {
    const toml = readFileSync(join(root, "osdk.toml"), "utf8");
    const section = /^\[registries\.npm\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml)?.[1] ?? "";
    const url = /^\s*default\s*=\s*"([^"]+)"/m.exec(section)?.[1];
    return url && /^https:\/\//.test(url) ? url : null;
  } catch {
    return null;
  }
}

/** Restart the background service a moment after replying, so the caller gets the answer. */
export function restartSoon(app: App) {
  setTimeout(() => {
    // The same entry this server was started with (src/cli.ts or dist/src/cli.js).
    spawn(process.execPath, [process.argv[1], "--home", app.home, "service", "restart"], { detached: true, stdio: "ignore" }).unref();
  }, 800);
}
