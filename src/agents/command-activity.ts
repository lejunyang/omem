import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Whether a command an agent runs is still working while it prints nothing (acp.ts idle watchdog).
 *
 * The command is not omem's child: the agent started it. omem started the agent, so it can walk the
 * agent's process tree. Only processes started after the tool call began count: the agent itself, a
 * sandbox launcher and MCP servers started earlier keep running whether or not the command works.
 * Each one's work is its CPU time plus the bytes it read and wrote (a download reads a socket and
 * writes a file at little CPU). A process that appeared since the last look counts as work too
 * (a build starts a compiler per crate).
 *
 * Linux only (/proc). Elsewhere `null`: the caller falls back to a fixed wait.
 */
export type CommandActivity = Map<number, number>;

/** Clock ticks per second of /proc's times: 100 on every Linux omem runs on. */
const CLK_TCK = 100;

export function commandActivity(rootPid: number | undefined, since: number, proc = "/proc"): CommandActivity | null {
  if (!rootPid || (proc === "/proc" && process.platform !== "linux")) return null;
  let bootMs: number;
  let entries: string[];
  try {
    const btime = /^btime\s+(\d+)/m.exec(readFileSync(join(proc, "stat"), "utf8"));
    if (!btime) return null;
    bootMs = Number(btime[1]) * 1000;
    entries = readdirSync(proc).filter((d) => /^\d+$/.test(d));
  } catch { return null; }
  const info = new Map<number, { ppid: number; cpu: number; startMs: number }>();
  for (const d of entries) {
    try {
      const stat = readFileSync(join(proc, d, "stat"), "utf8");
      // The command name sits in parentheses and may hold spaces: the fields start after the last ")".
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      info.set(Number(d), { ppid: Number(f[1]), cpu: Number(f[11]) + Number(f[12]), startMs: bootMs + (Number(f[19]) / CLK_TCK) * 1000 });
    } catch { /* gone meanwhile */ }
  }
  if (!info.has(rootPid)) return null;
  const children = new Map<number, number[]>();
  for (const [pid, p] of info) children.set(p.ppid, [...children.get(p.ppid) ?? [], pid]);
  const out: CommandActivity = new Map();
  const queue = [...children.get(rootPid) ?? []];
  // Started a moment before the tool call was reported still belongs to it.
  const from = since - 2_000;
  while (queue.length) {
    const pid = queue.shift()!;
    queue.push(...children.get(pid) ?? []);
    const p = info.get(pid)!;
    if (p.startMs < from) continue;
    out.set(pid, p.cpu + ioBytes(join(proc, String(pid), "io")));
  }
  return out;
}

function ioBytes(path: string) {
  try {
    const text = readFileSync(path, "utf8");
    const n = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0);
    return n("rchar") + n("wchar");
  } catch { return 0; }
}

/** Some process started since `before`, or one of them did work: the command is not stuck. */
export function commandProgressed(before: CommandActivity, now: CommandActivity) {
  for (const [pid, work] of now) {
    const was = before.get(pid);
    if (was === undefined || work > was) return true;
  }
  return false;
}

let probe = commandActivity;
/** The probe acp.ts uses. */
export const probeCommand = (rootPid: number | undefined, since: number) => probe(rootPid, since);
export function setCommandProbeForTests(fn: typeof commandActivity | null) { probe = fn ?? commandActivity; }
