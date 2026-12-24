import { spawnSync } from "node:child_process";
import { connect, createServer } from "node:net";

/** Helpers for the local processes omem runs behind a proxy (web VS Code, plugin services). */

export function freePort() {
  return new Promise<number>((ok, fail) => {
    const s = createServer();
    s.once("error", fail).listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });
}

export const reachable = (p: number) =>
  new Promise<boolean>((ok) => {
    const s = connect(p, "127.0.0.1");
    s.once("connect", () => (s.destroy(), ok(true)));
    s.once("error", () => ok(false));
  });

/** A running process's command line ("" when it is gone or cannot be read). */
export function commandLine(pid: number) {
  const r = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", windowsHide: true })
    : spawnSync("ps", ["-p", String(pid), "-o", "args="], { encoding: "utf8" });
  return (r.stdout ?? "").trim();
}

/**
 * Stop a process and what it started (Windows: the whole tree; elsewhere: its process group, else itself).
 * Only a real child's pid: `kill(-1)` signals every process of this user and `kill(-pid)` of 0 or 1
 * this process's own group or init, so anything not above 1 (an unknown pid) is refused.
 */
export function killPid(pid: number) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {}
    }
  }
}

/**
 * Stop a process and everything under it for good, agents included: elsewhere than on Windows each of those has a
 * process group of its own (agent/host/spawn.ts), which `killPid` does not reach.
 */
export function killTree(pid: number) {
  if (process.platform === "win32") return void spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
  const kids = new Map<number, number[]>();
  for (const line of (spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "").split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child) kids.set(parent, [...(kids.get(parent) ?? []), child]);
  }
  const tree = [pid];
  for (const p of tree) tree.push(...(kids.get(p) ?? []));
  // What it started first: its own end would be the last thing this does when it is this process.
  for (const p of tree.reverse()) try { process.kill(p, "SIGKILL"); } catch { /* gone by itself */ }
}

/** Running processes whose command line matches (a read-only listing: nothing is stopped). */
export function findProcesses(match: RegExp): { pid: number; cmd: string }[] {
  const r = process.platform === "win32"
    ? spawnSync("powershell", ["-NoProfile", "-Command", 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'], { encoding: "utf8", windowsHide: true, timeout: 20_000, maxBuffer: 20_000_000 })
    : spawnSync("ps", ["-eo", "pid=,args="], { encoding: "utf8", timeout: 20_000, maxBuffer: 20_000_000 });
  const out: { pid: number; cmd: string }[] = [];
  for (const line of (r.stdout ?? "").split(/\r?\n/)) {
    const m = process.platform === "win32" ? /^(\d+)\t(.*)$/.exec(line) : /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m && Number(m[1]) !== process.pid && match.test(m[2])) out.push({ pid: Number(m[1]), cmd: m[2] });
  }
  return out;
}
