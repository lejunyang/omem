import type { App } from "../../../core/app.ts";
import { recordIncident } from "./incidents.ts";
import { HttpError } from "../../../core/util.ts";

/**
 * omem's own faults inside a tool call, watched (core/health.ts). A tool that throws gives its message back
 * to the agent as the call's error, which is right for a refusal (HttpError, a message written for it) and
 * hides a bug: a TypeError or a database error reached the agent, the agent worked around it, and nobody
 * heard of it (stay_quiet failed 73 times in two weeks so). Those are counted here by tool and by what
 * they said, written to the error log with their stack once an hour, and judged every minute: the same
 * fault several times within the hour tells the owner.
 */

/** The same fault this many times within an hour: the owner is told. */
export const TOOL_BUGS_BAD = 3;
const HOUR = 3600_000;

type Bug = { tool: string; sig: string; message: string; runId: string | null; at: number };

let window: Bug[] = [];
let recent: Bug[] = [];
const logged = new Map<string, number>();

/** A fault of omem's own, as against a refusal or a failure the tool reports on purpose. */
export function isHostBug(error: unknown): error is Error {
  if (!(error instanceof Error) || error instanceof HttpError) return false;
  const code = String((error as { code?: unknown }).code ?? "");
  return error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError || error instanceof SyntaxError
    || code.startsWith("ERR_SQLITE") || code === "ERR_SQL_DRIVER" || /\bSQLITE_[A-Z]+\b|SQLite/.test(error.message);
}

/** What a fault says with its ids and numbers taken out: the same fault on other data is one. */
export function bugSignature(message: string) {
  return message.replace(/\b[a-z]{1,4}0[0-9a-z]{12,}\b/g, "<id>").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 160);
}

export async function noteToolBug(app: App, tool: string, error: Error, runId: string | null | undefined, now = Date.now()) {
  const bug: Bug = { tool, sig: `${tool}: ${bugSignature(error.message)}`, message: error.message.slice(0, 300), runId: runId ?? null, at: now };
  await recordIncident(app, { area: "tool", code: "host-bug", severity: "error", message: error.message, fingerprint: bug.sig, runId, detail: { tool, stack: error.stack } });
  window.push(bug);
  recent.push(bug);
  if (recent.length > 2000) recent = recent.slice(-1000);
  const last = logged.get(bug.sig) ?? 0;
  if (now - last >= HOUR) {
    logged.set(bug.sig, now);
    console.error(`[omem] 工具 ${tool} 出错（omem 自己的问题，运行 ${runId ?? "无"}）：${error.stack ?? error.message}`);
  }
}

/** The faults since the last time, by tool: for the health points. */
export function takeToolBugWindow(): Map<string, number> {
  const by = new Map<string, number>();
  for (const b of window) by.set(b.tool, (by.get(b.tool) ?? 0) + 1);
  window = [];
  return by;
}

export type ToolBugGroup = { tool: string; sig: string; message: string; n: number; runs: number };

/** The last hour's faults, the same ones together, the most frequent first. */
export function recentToolBugs(now = Date.now()): ToolBugGroup[] {
  recent = recent.filter((b) => now - b.at < HOUR);
  const groups = new Map<string, ToolBugGroup & { runIds: Set<string> }>();
  for (const b of recent) {
    const g = groups.get(b.sig) ?? { tool: b.tool, sig: b.sig, message: b.message, n: 0, runs: 0, runIds: new Set<string>() };
    g.n++;
    if (b.runId) g.runIds.add(b.runId);
    g.runs = g.runIds.size;
    groups.set(b.sig, g);
  }
  return [...groups.values()].map(({ runIds: _, ...g }) => g).sort((a, b) => b.n - a.n);
}

export function resetToolBugsForTests() {
  window = [];
  recent = [];
  logged.clear();
}
