import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { commandActivity, commandProgressed } from "../../../../src/kernel/agent/commands/command-activity.ts";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A /proc with boot time 1000 s and the given processes (start in seconds after boot, CPU in ticks). */
function fakeProc(procs: { pid: number; ppid: number; name: string; startS: number; cpu: number; io?: number }[]) {
  const root = mkdtempSync(join(tmpdir(), "omem-proc-"));
  dirs.push(root);
  writeFileSync(join(root, "stat"), "cpu  1 2 3\nbtime 1000\nprocesses 9\n");
  for (const p of procs) {
    mkdirSync(join(root, String(p.pid)));
    // Fields after the name: state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime … starttime (20th).
    const rest = ["S", p.ppid, 0, 0, 0, 0, 0, 0, 0, 0, 0, p.cpu, 0, 0, 0, 20, 0, 1, 0, p.startS * 100, 0];
    writeFileSync(join(root, String(p.pid), "stat"), `${p.pid} (${p.name}) ${rest.join(" ")}\n`);
    if (p.io !== undefined) writeFileSync(join(root, String(p.pid), "io"), `rchar: ${p.io}\nwchar: 0\nsyscr: 1\n`);
  }
  return root;
}

describe("what a silent command's processes are doing", () => {
  // The tool call began 50 s after boot.
  const since = (1000 + 50) * 1000;

  it("counts only processes the command started, under the agent, and sees new ones and growing work", () => {
    const before = fakeProc([
      { pid: 10, ppid: 1, name: "traex", startS: 5, cpu: 900 },
      { pid: 11, ppid: 10, name: "mcp server", startS: 6, cpu: 300 },
      { pid: 12, ppid: 10, name: "sh -c cargo build", startS: 60, cpu: 1 },
      { pid: 13, ppid: 12, name: "cargo", startS: 61, cpu: 40, io: 1000 },
      { pid: 99, ppid: 1, name: "elsewhere", startS: 70, cpu: 5 },
    ]);
    const a = commandActivity(10, since, before)!;
    expect([...a.keys()].sort()).toEqual([12, 13]);
    expect(a.get(13)).toBe(1040);
    // Nothing moved: not progress. A compiler appeared, or cargo read more: progress.
    expect(commandProgressed(a, new Map(a))).toBe(false);
    expect(commandProgressed(a, new Map([...a, [14, 0]]))).toBe(true);
    expect(commandProgressed(a, new Map([[12, 1], [13, 1100]]))).toBe(true);
    // A compiler that exited is not progress by itself.
    expect(commandProgressed(a, new Map([[12, 1]]))).toBe(false);
  });

  it("finds nothing when the agent waits without a command of its own, and gives up where it cannot look", () => {
    const proc = fakeProc([{ pid: 10, ppid: 1, name: "traex", startS: 5, cpu: 900 }, { pid: 11, ppid: 10, name: "mcp", startS: 6, cpu: 3 }]);
    expect(commandActivity(10, since, proc)!.size).toBe(0);
    expect(commandActivity(77, since, proc)).toBeNull();
    expect(commandActivity(undefined, since, proc)).toBeNull();
    if (process.platform !== "linux") expect(commandActivity(process.pid, since)).toBeNull();
  });
});
