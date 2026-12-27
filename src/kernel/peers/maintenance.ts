import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { App } from "../../core/app.ts";

/** Read backwards until the requested lines are complete. Only local callers can lift the peer byte limit. */
export function tail(file: string, lines: number, maxBytes = 2_000_000) {
  let fd: number;
  try { fd = openSync(file, "r"); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw e;
  }
  try {
    const size = fstatSync(fd).size;
    const floor = Math.max(0, size - maxBytes);
    const parts: Buffer[] = [];
    for (let end = size; end > floor && lines > 0;) {
      const start = Math.max(floor, end - 64 * 1024);
      const block = Buffer.allocUnsafe(end - start);
      const count = readSync(fd, block, 0, block.length, start);
      // A final newline terminates the last line. Earlier adjacent newlines represent blank lines.
      let i = count - 1;
      for (; i >= 0; i--) {
        if (block[i] === 10 && start + i !== size - 1 && --lines === 0) break;
      }
      parts.push(block.subarray(i + 1, count));
      end = start;
    }
    const bytes = Buffer.concat(parts.reverse());
    // The byte limit can fall inside a UTF-8 character. Decode once across all block boundaries.
    let offset = 0;
    while (offset < bytes.length && (bytes[offset] & 0xc0) === 0x80) offset++;
    return bytes.toString("utf8", offset).replace(/\r\n/g, "\n").replace(/\n$/, "");
  } finally { closeSync(fd); }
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
