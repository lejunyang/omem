import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { OWNER } from "../../../core/users.ts";
import { COMMAND_FULL_OUTPUT_LIMIT, COMMAND_OUTPUT_LIMIT, COMMAND_TIMEOUT_SEC } from "../../../core/util.ts";
import { catalogProfile } from "../backends/catalog.ts";
import { gatePaths } from "../commands/command-gate.ts";
import { collectedExecution } from "../commands/command-executor.ts";
import { credentialCommand } from "./credential-outcome.ts";
import { availableLogin } from "./credentials.ts";
import type { DescribedOperation } from "../commands/operation-facts.ts";
import { launchRun } from "../egress/egress-run.ts";
import { decide, operationWho } from "../commands/operation-policy.ts";
import { ownRun } from "../run/own-run.ts";
import { captureTapeFiles, watchTapeFiles } from "../../../loops/improve/evals/tape-files.ts";
import { launch, stop } from "../host/spawn.ts";
import type { ToolContext } from "../../tools/context.ts";
import type { AgentProfile } from "../../../core/config.ts";
import type { OwnSandbox } from "../sandbox/own-sandbox.ts";

export type Execution = { code: number; stdout: string; stderr: string };
export type Entry = NonNullable<ReturnType<typeof credentialCommand>>;

/**
 * Binary streams stay separate on the wire. The agent gets each stream whole up to `limit` (beyond it
 * the end, with a line saying so); `output`, what judging the outcome reads, is a short tail of both.
 */
export async function collect(child: ChildProcess & Pick<ChildProcessWithoutNullStreams, "stdout" | "stderr">, signal: AbortSignal, limit = COMMAND_FULL_OUTPUT_LIMIT) {
  let output = "", cut = false;
  function keep(stream: NodeJS.ReadableStream) {
    const chunks: Buffer[] = [];
    let size = 0;
    const decoder = new StringDecoder("utf8");
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      while (size > limit) {
        const over = size - limit, first = chunks[0];
        cut = true;
        if (first.length <= over) { chunks.shift(); size -= first.length; }
        else { chunks[0] = first.subarray(over); size -= over; }
      }
      output = (output + decoder.write(chunk)).slice(-COMMAND_OUTPUT_LIMIT);
    });
    stream.once("end", () => { output = (output + decoder.end()).slice(-COMMAND_OUTPUT_LIMIT); });
    return () => Buffer.concat(chunks);
  }
  const stdout = keep(child.stdout), stderr = keep(child.stderr);
  const abort = () => stop(child);
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();
    const [code] = await once(child, "close");
    const size = limit < 1024 * 1024 ? `${Math.round(limit / 1000)} KB` : `${Math.round(limit / 1024 / 1024)} MB`;
    const err = cut ? Buffer.concat([stderr(), Buffer.from(`\n[omem] 输出超过 ${size}，前面的部分没有保留；把结果写进文件再读\n`)]) : stderr();
    const execution: Execution = { code: signal.aborted ? 1 : code ?? 1, stdout: stdout().toString("base64"), stderr: err.toString("base64") };
    return { execution, output };
  } finally { signal.removeEventListener("abort", abort); }
}

/** A line at the end of what the agent sees of a command (its stderr). */
export function withNotice(execution: Execution, notice: string): Execution {
  return { ...execution, stderr: Buffer.concat([Buffer.from(execution.stderr, "base64"), Buffer.from(notice)]).toString("base64") };
}

const realDir = (p: string) => { try { return realpathSync(p); } catch { return p; } };

export function commandEnv(owner: boolean, guarded: string) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "WINDIR", "PATHEXT", "LANG", "LC_ALL", "TZ", "TEMP", "TMP"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Never the command gate's wrappers (whatever path reaches them): the wrapper would ask omem again.
  const gates = new Set([guarded, process.env.OMEM_COMMAND_GATE].filter((p): p is string => !!p).map(realDir));
  env.PATH = (process.env.PATH ?? "").split(delimiter).filter(p => isAbsolute(p) && !gates.has(realDir(p))).join(delimiter);
  if (owner) {
    env.HOME = env.USERPROFILE = homedir();
    for (const key of ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "APPDATA", "LOCALAPPDATA"]) {
      if (process.env[key]) env[key] = process.env[key];
    }
  }
  return env;
}

type LentCall = { profile: AgentProfile; own?: OwnSandbox; command: string; args: string[]; cwd: string; owner: boolean;
  commandLogin?: Record<string, string>; signal?: AbortSignal; check?: () => unknown };
/**
 * A command on someone's login, started by omem in a throwaway directory apart from the run's own sandbox. The
 * conformance matrix starts its probe through here too (sandbox-conformance.ts): what it finds holds for real calls.
 */
export function launchLent(ctx: ToolContext, { profile, own, command, args, cwd, owner, commandLogin, signal, check }: LentCall) {
  const { app, runId } = ctx;
  return launchRun(profile, { app, runId, source: "executor", context: ctx, signal, ownSandbox: own }, async (sandbox, ownSandbox) => {
    signal?.throwIfAborted();
    await check?.();
    signal?.throwIfAborted();
    return launch(command, args, { cwd, sandbox, ownSandbox, commandLogin, baseEnv: commandEnv(owner, gatePaths(app.home).guarded), directOnly: true, stdin: "ignore" });
  });
}

export type Ran = { execution: Execution; output: string; aborted: boolean };
export const THROWAWAY_NOTICE = "[omem] 这条命令在一次性的隔离目录里运行，看不到本轮的 /tmp 和你所在的目录，命令自己写出的文件拿不到；要保存输出请用重定向（> 文件）\n";
/** `commandCwd`: the directory the agent ran the command from, as its sandbox names it. */
export type Caller = ToolContext & { runId: string; commandCwd?: string; operation?: DescribedOperation | null };

/** The gate already decided this call without using approvals or lending. The agent's cwd never mounts here. */
export async function evaluationExecution(ctx: Caller, entry: Entry, args: string[], eligible: () => boolean, runSignal: AbortSignal) {
  const { app, runId } = ctx, { method, command } = entry;
  const signal = AbortSignal.any([runSignal, method.signal, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000)]);
  const allowed = async () => !signal.aborted && eligible() && await availableLogin(app, OWNER, method.kind);
  if (!await allowed()) return null;
  const scratch = mkdtempSync(join(tmpdir(), "omem-eval-command-"));
  try {
    const cwd = realpathSync(scratch);
    const files = watchTapeFiles(args, cwd);
    const profile = catalogProfile({ id: method.kind, name: method.name, command: command.name });
    const check = async (cwd: string) => {
      const { action } = decide(app, { kind: "command", executable: command.name, argv: args, cwd }, await operationWho(ctx));
      if (!await allowed() || (action !== "allow" && action !== "log")) throw new Error("操作规则或登录已变化");
    };
    let child: ChildProcess & Pick<ChildProcessWithoutNullStreams, "stdout" | "stderr">;
    if (app.config.agents.ownSandbox.mode !== "off") {
      const own = (await ownRun(app, profile, cwd, false, undefined, { kind: null, credentialState: command })).box;
      if (!own) return null;
      const commandSandbox = { profile, own, workspace: { rw: [cwd], ro: [] } };
      child = (await collectedExecution({ ...ctx, commandSandbox }, { command: command.name, args, cwd }, command, method, signal, check)).child;
      child.stdin?.end();
    } else {
      const baseEnv = commandEnv(true, gatePaths(app.home).guarded);
      baseEnv.TMPDIR = baseEnv.TEMP = baseEnv.TMP = cwd;
      for (const key of command.loginEnv ?? []) if (process.env[key] !== undefined) baseEnv[key] = process.env[key];
      child = await launchRun(profile, { app, runId, source: "executor", context: ctx, signal }, async () => {
        await check(cwd);
        signal.throwIfAborted();
        return launch(command.name, args, { cwd, baseEnv, directOnly: true, stdin: "ignore" });
      });
    }
    const { execution } = await collect(child, signal, 200_000);
    if (signal.aborted) return null;
    const captured = captureTapeFiles(files);
    return { ...execution, ...(captured.length ? { files: captured } : {}) };
  } catch {
    return null;
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
