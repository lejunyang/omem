import { dbEvent } from "../../../core/db.ts";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { getSpace, spaceDir } from "../../../core/spaces.ts";
import { truncate } from "../../../core/util.ts";
import { commandGate, commandGateDir, gatePaths, withGatePath } from "../commands/command-gate.ts";
import { visibleCommands } from "../commands/command-entry.ts";
import { credentialCommand } from "../credentials/credential-outcome.ts";
import { credentialReadOnly, describeCall, noteOperationFactHit } from "../commands/operation-facts.ts";
import { OWNER } from "../../../core/users.ts";
import { commandDeclarations, protectedCommandLabels } from "../credentials/credential-registry.ts";
import { executableName, operationWho } from "../commands/operation-policy.ts";
import { under } from "./own-sandbox.ts";
import { onToolTokenRevoked } from "../../../agents/tools.ts";
import type { ToolContext } from "../../tools/context.ts";

const STDOUT_LIMIT = 40_000;
const STDERR_LIMIT = 10_000;
// Kept out of the command's environment: the backends' own keys and omem's (the gate gets this run's token below).
const notForCommands = /^(?:OPENAI|ANTHROPIC|CLAUDE|CODEX|TRAE|DOUBAO|GEMINI)_|^OMEM_/i;

type Args = { command: string; args: string[]; cwd?: string; stdin?: string; timeout_sec: number };

/** Whether `command args` is one omem protects (a plugin's declaration or the owner's), as the gate would take it. */
export function protectedCall(ctx: ToolContext, command: string, args: string[]) {
  const name = executableName(command);
  const declared = commandDeclarations(ctx.app.config.security.protectedCommands).filter(c => executableName(c.name) === name);
  if (!declared.length) return false;
  // A name declared only for some subcommands (a plugin's remote git): the rest of it is an ordinary command.
  return declared.some(c => !c.subcommand?.length) || !!credentialCommand(command, args);
}

/**
 * run_protected_command: a protected command for a backend whose terminal cannot run them (the Doubao CLI's
 * terminal has no run token, doubao-cli.ts `withoutRunToken`). The command goes through this run's own
 * wrapper with this run's token, exactly as from a terminal that can: the gate's rules, approvals, logins,
 * the executor of a sandboxed run, outcome reports and recordings all apply unchanged.
 */
export async function runProtectedCommand(ctx: ToolContext, a: Args) {
  const { app } = ctx;
  if (!ctx.token || !ctx.runId || ctx.actor !== "agent") return "只有 omem 的运行能用这个工具。";
  const command = a.command.trim();
  if (/[\\/]/.test(command)) return "command 只写程序名（不带路径）。";
  const guestSpec = ctx.role === "guest" && (await operationWho(ctx)).guestSpec;
  if (!protectedCall(ctx, command, a.args)) {
    if (guestSpec) return (await commandGate(app, ctx, { command, args: a.args, cwd: a.cwd ?? "" })).message!;
    const known = protectedCommandLabels(app.config.security.protectedCommands, await visibleCommands(ctx));
    return `${[command, ...a.args.slice(0, 2)].join(" ")} 不是 omem 登记的受保护命令，用你自己的终端运行。${known.length ? `经这个工具运行的是：${known.join("、")}。` : ""}`;
  }
  const sandboxed = !!ctx.commandSandbox;
  const gateDir = commandGateDir(app, sandboxed);
  if (!gateDir) return "这台机器上没有准备好命令入口，执行不了。";
  const space = await getSpace(app, ctx.spaceId);
  const work = ctx.commandSandbox?.workspace, privateTmp = work?.privateTmp;
  // In a sandboxed run /tmp is its private folder (which also shows up at its own path, sandbox.ts privateTmpAlias),
  // except for the run's own workspace folders mounted there.
  const mounted = (path: string) => [...(work?.ro ?? []), ...(work?.rw ?? [])].some(dir => under(path, dir));
  const asked = a.cwd && privateTmp && /^\/tmp(?=\/|$)/.test(posix.normalize(a.cwd)) && !mounted(posix.normalize(a.cwd))
    ? join(privateTmp, posix.relative("/tmp", posix.normalize(a.cwd))) : a.cwd;
  const cwd = asked ?? privateTmp ?? space.rootPath ?? spaceDir(app, space.id);
  if (!isAbsolute(cwd)) return "cwd 要写绝对路径。";
  try { if (!statSync(cwd).isDirectory()) return `cwd 不是目录：${cwd}`; } catch { return `cwd 不存在：${cwd}`; }
  const cloudRead = ctx.via === "cloud-http" && !guestSpec;
  const entry = cloudRead ? credentialCommand(command, a.args) : null;
  const call = { command, argv: a.args, cwd, member: ctx.userId, runId: ctx.runId };
  const operation = entry ? await describeCall(app, entry, call, ctx) : null;
  if (cloudRead && (!entry || !(await credentialReadOnly(app, entry, { ...call, member: OWNER }, operation)).read))
    return `${[command, ...a.args.slice(0, 3)].join(" ")} 不是登记为只读的调用：云端运行经这个工具只能跑只读命令，没有执行。要写的操作交给本机的后端（run_agent），或在结果里写明该用哪条命令。`;
  // A sandboxed run's wrapper is the one inside its sandbox (`isolated`): every allowed call runs in the
  // run's executor and streams back, nothing on this host directly.
  const script = sandboxed ? gatePaths(join(app.home, "bin", "sandbox")).script : gatePaths(app.home).script;
  const base = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !notForCommands.test(k))) as Record<string, string>;
  const env = withGatePath({ ...base, OMEM_URL: app.baseUrl, OMEM_TOKEN: ctx.token, ...(guestSpec && { OMEM_GUEST_SPEC: guestSpec }) }, gateDir);
  const started = Date.now();
  const result = await new Promise<{ code: number | null; signal: string | null; stdout: string; stderr: string; cutOut: boolean; cutErr: boolean; timedOut: boolean; ended: boolean; error?: string }>(resolve => {
    const child = spawn(process.execPath, [script, command, ...a.args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "", cutOut = false, cutErr = false, timedOut = false, ended = false, error: string | undefined;
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      if (stdout.length >= STDOUT_LIMIT) { cutOut = true; return; }
      stdout += d;
      if (stdout.length > STDOUT_LIMIT) { stdout = stdout.slice(0, STDOUT_LIMIT); cutOut = true; }
    });
    // The tail: omem's own lines ([omem] …: whose login, why it failed) come last.
    child.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
      if (stderr.length > STDERR_LIMIT) { stderr = stderr.slice(-STDERR_LIMIT); cutErr = true; }
    });
    // The wrapper passes SIGTERM on to the command; a command that ignores it is killed.
    let killer: NodeJS.Timeout | undefined;
    const stop = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killer ??= setTimeout(() => child.kill("SIGKILL"), 5000);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, a.timeout_sec * 1000);
    const off = onToolTokenRevoked(ctx.token!, () => { ended = true; stop(); });
    child.on("error", e => { error = e.message; });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killer) clearTimeout(killer);
      off();
      resolve({ code, signal, stdout, stderr, cutOut, cutErr, timedOut, ended, error });
    });
    child.once("spawn", () => dbEvent(() => noteOperationFactHit(app, ctx.runId, operation)));
    child.stdin.on("error", () => {});
    child.stdin.end(a.stdin ?? "");
  });
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  const status = result.error ? `没能启动：${result.error}`
    : result.ended ? "这一轮已结束，命令已停止"
    : result.timedOut ? `超过 ${a.timeout_sec} 秒没结束，已停止`
    : result.signal ? `被信号 ${result.signal} 终止`
    : `退出码 ${result.code}`;
  const parts = [`${status}（${seconds} 秒，cwd：${cwd}）`];
  if (result.stdout) parts.push(`stdout${result.cutOut ? `（只保留前 ${STDOUT_LIMIT} 字；要完整输出就让命令写文件再读）` : ""}：\n${result.stdout}`);
  if (result.stderr) parts.push(`stderr${result.cutErr ? `（只保留最后 ${STDERR_LIMIT} 字）` : ""}：\n${result.stderr}`);
  if (!result.stdout && !result.stderr) parts.push("（没有输出）");
  return parts.join("\n\n");
}

/** For a report about a protected command run in a terminal that cannot run them (command-trouble.ts). */
export function useToolInstead(command: string) {
  return `这个后端的终端执行不了 omem 登记的命令（${truncate(command, 60)}），不是被沙箱挡住，也不是没登录：改用 omem 工具 run_protected_command 运行同一条命令（command 和 args 分开写）。`;
}
