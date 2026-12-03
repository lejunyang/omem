import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { StringDecoder } from "node:string_decoder";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { audit } from "../auth/permissions.ts";
import type { App } from "../core/app.ts";
import { activeUser, findUser, nameForOthers, OWNER, userName } from "../core/users.ts";
import { COMMAND_FULL_OUTPUT_LIMIT, COMMAND_OUTPUT_LIMIT, COMMAND_TIMEOUT_SEC } from "../core/util.ts";
import { catalogProfile } from "./catalog.ts";
import { localAccount } from "./accounts.ts";
import { commandLine, gatePaths } from "./command-gate.ts";
import { collectedExecution, ISOLATED_CWD_NOTICE } from "./command-executor.ts";
import { actingAs } from "../rules/acting.ts";
import { confirmCredential, confirmOwnerWrite } from "./credential-confirm.ts";
import { recentApplicationUrl, applicationUrl, checkAccess, knownAccess, sharedHolders } from "./credential-access.ts";
import { borrowedAiLogin, clearDeniedWrite, commandResource, commandWords, credentialArgs, credentialCommand, credentialOutcome, deniedWrite } from "./credential-outcome.ts";
import { credentialMethods } from "./credential-registry.ts";
import { availableLogin, readOnlyCredentialCall, canStartLogin, credentialHold, credentialMemberEnv, credentialRefreshPending, inviteCredential, startCredentialLogin, usableCredential } from "./credentials.ts";
import { waitForCredential } from "./credential-wait.ts";
import { launchRun } from "./egress-run.ts";
import { decide, digest, operationWho } from "./operation-policy.ts";
import { ownRun } from "./own-run.ts";
import { addRunEvent, getRun } from "./runs.ts";
import { sandboxSupport } from "./sandbox.ts";
import { launch, stop } from "./spawn.ts";
import type { ToolContext } from "./tools.ts";

type Execution = { code: number; stdout: string; stderr: string };
type Entry = NonNullable<ReturnType<typeof credentialCommand>>;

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
    const err = cut ? Buffer.concat([stderr(), Buffer.from(`\n[omem] 输出超过 ${Math.round(limit / 1024 / 1024)} MB，前面的部分没有保留；把结果写进文件再读\n`)]) : stderr();
    const execution: Execution = { code: signal.aborted ? 1 : code ?? 1, stdout: stdout().toString("base64"), stderr: err.toString("base64") };
    return { execution, output };
  } finally { signal.removeEventListener("abort", abort); }
}

/** A line at the end of what the agent sees of a command (its stderr). */
function withNotice(execution: Execution, notice: string): Execution {
  return { ...execution, stderr: Buffer.concat([Buffer.from(execution.stderr, "base64"), Buffer.from(notice)]).toString("base64") };
}

const realDir = (p: string) => { try { return realpathSync(p); } catch { return p; } };

function commandEnv(owner: boolean, guarded: string) {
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

type Ran = { execution: Execution; output: string; aborted: boolean };
const THROWAWAY_NOTICE = "[omem] 这条命令在一次性的隔离目录里运行，看不到本轮的 /tmp 和你所在的目录，命令自己写出的文件拿不到；要保存输出请用重定向（> 文件）\n";
/** `commandCwd`: the directory the agent ran the command from, as its sandbox names it. */
type Caller = ToolContext & { runId: string; commandCwd?: string };

/**
 * The requester's own login in a sandboxed run: the command runs in the run's executor, as it would
 * when streamed (command-executor.ts), so it sees this turn's /tmp and workspace and runs where the
 * agent is. Never for someone else's login: a folder the agent can write is no place to run another
 * person's login from (a tool may read its settings from there), so those keep a throwaway directory.
 */
function inRunExecutor(ctx: Caller, holder: string) {
  return holder === (ctx.userId ?? OWNER) && !!ctx.commandSandbox && ctx.actor === "agent" && !ctx.shadow && !ctx.view && !ctx.boardAccess &&
    ctx.role !== "guest" && !actingAs(ctx.runId) && !!sandboxSupport().bwrap;
}

/**
 * Run one declared command with `holder`'s login (the owner's machine login, or a member's
 * account directory): the requester's own in the run's executor when it has one (inRunExecutor),
 * otherwise in a throwaway directory. "unavailable": this machine cannot run it as that
 * holder (no sandbox); undefined: starting it failed.
 */
async function runWith(ctx: Caller, entry: Entry, args: string[], holder: string, eligible: () => boolean,
  runSignal: AbortSignal, event?: { reason: string; text: string; audited?: string; ownerApproved?: boolean }): Promise<Ran | "unavailable" | undefined> {
  const { app, runId } = ctx, { method, command } = entry, owner = holder === OWNER;
  if (!owner && !sandboxSupport().ok) return "unavailable";
  const signal = AbortSignal.any([runSignal, method.signal, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000)]);
  const start = (cwd: string) => {
    if (!eligible()) throw new Error("出借设置或运行已变化");
    const rule = decide(app, { kind: "command", executable: command.name, argv: args, cwd }, { ...operationWho(ctx), member: holder });
    // The requester's own login: the command gate already decided this command for him, an approval included.
    // Or the owner approved this very call on his own login (ownerWriteExecution).
    const approved = rule.action === "approve" && (holder === (ctx.userId ?? OWNER) || owner && !!event?.ownerApproved);
    if (rule.action !== "allow" && rule.action !== "log" && !approved) throw new Error("持有人的命令规则需要另行放行");
    if (event) {
      const detail = { runId, holder, command: command.name, argsHash: digest(args), resource: commandResource(command, args) ?? null, reason: event.reason };
      if (event.audited) audit(app, ctx.userId ?? OWNER, event.audited, method.kind, detail);
      addRunEvent(app, runId, "status", { ...detail, text: event.text });
    }
  };
  if (inRunExecutor(ctx, holder)) {
    try {
      const call = { command: command.name, args, cwd: ctx.commandCwd ?? "" };
      const { child, shared } = await collectedExecution(ctx, call, command, method, signal, start);
      const { execution, output } = await collect(child, signal);
      return { execution: shared ? execution : withNotice(execution, ISOLATED_CWD_NOTICE), output, aborted: signal.aborted };
    } catch {
      return;
    }
  }
  const cwd = mkdtempSync(join(tmpdir(), "omem-credential-"));
  try {
    const account = owner ? undefined : { ...localAccount(app, holder, method.kind), masked: [], env: credentialMemberEnv(app, holder, method),
      borrowed: { state: command.state ?? [], dirs: [] } };
    const profile = { ...catalogProfile({ id: method.kind, name: method.name, command: command.name }), ownAccount: account };
    const ownBox = owner && app.config.agents.ownSandbox.mode !== "off" ? ownRun(app, profile, cwd, false, undefined, { kind: null, credentialState: command.state }).box : undefined;
    if (owner && app.config.agents.ownSandbox.mode !== "off" && !ownBox) return "unavailable";
    const child = await launchRun(profile, { app, runId, source: "executor", context: ctx, signal, ownSandbox: ownBox }, (sandbox, ownSandbox) => {
      start(cwd);
      return launch(command.name, args, { cwd, sandbox, ownSandbox, baseEnv: commandEnv(owner, gatePaths(app.home).guarded), directOnly: true, stdin: "ignore" });
    });
    const { execution, output } = await collect(child, signal);
    return { execution: withNotice(execution, THROWAWAY_NOTICE), output, aborted: signal.aborted };
  } catch {
    return;
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

/**
 * Settings → 安全 → 本人的登录兜底: a member's read-only command uses the member's own login first;
 * when that gives nothing usable (no login, expired, no permission) the member is asked to authorize
 * and the owner's login answers this command now, without waiting for them.
 */
export function ownerFallback(app: App, ctx: ToolContext, said = false) {
  const requester = ctx.userId ?? OWNER;
  return (said || app.config.credentials.ownerFallback && app.config.credentials.lending === "auto") && requester !== OWNER &&
    ctx.actor === "agent" && !!ctx.runId && !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest" &&
    (ctx.commandHomeUser === requester || ctx.commandHomeUser === OWNER);
}

/**
 * The owner said in the conversation that a member's working turn may use their login (front-desk.ts
 * useOwnerLogin): that turn's read-only commands go to the owner's login directly, whatever the fallback
 * and lending settings say. Read on every call; nothing lasts beyond the run.
 */
export const ownerSaid = (app: App, runId: string, requester: string) => requester !== OWNER && !!getRun(app, runId).output.ownerLogin;

const REASON_TEXT = { none: "没有可用的", unauthenticated: "没登录", expired: "登录过期了", denied: "没有这个资源的权限" } as const;

async function fallbackExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean, runSignal: AbortSignal, executor: boolean) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER, { method, command } = entry, { kind } = method;
  const said = ownerSaid(app, runId, requester);
  // In a run that borrows the owner's HOME the command would otherwise just run with the owner's login.
  // A sandboxed run cannot: its wrapper only runs credential commands through the executor, which
  // keeps the run's own identity, so the owner's login answers here as in an isolated run.
  const ownHome = ctx.commandHomeUser === requester, isolated = ownHome || executor;
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) && ownerFallback(app, ctx, said && ownerSaid(app, runId, requester));
  const name = userName(app, requester);
  let last: Execution | undefined, reason: keyof typeof REASON_TEXT = "none", applyUrl: string | null = null;
  if (!said && usableCredential(app, requester, kind)) {
    const own = await runWith(ctx, entry, args, requester, eligible, runSignal,
      { reason: "发起人自己的登录", text: `使用${name}自己的${method.name}运行 ${display}。` });
    if (own && own !== "unavailable") {
      last = own.execution;
      if (own.aborted || !eligible()) return { execution: last };
      const result: { reason?: "unauthenticated" | "expired" | "denied" | "failed"; applyUrl?: string | null } =
        await credentialOutcome(app, requester, runId, { command: command.name, args, code: last.code, output: own.output }, false);
      if (!result.reason || result.reason === "failed") return { execution: last };
      reason = result.reason;
      applyUrl = result.applyUrl ?? null;
    } else if (ownHome) return { notice: `无法用${name}自己的${method.name}运行这条命令` };
    // Not isolated and his login cannot be started here: the owner's login below still answers.
  }
  const hold = credentialHold(app, OWNER, kind);
  const lends = hold.sharing.scope === "all" || hold.sharing.scope === "members" && hold.sharing.members.includes(requester);
  const usable = (lends || said) && availableLogin(app, OWNER, kind, hold) &&
    app.config.agents.accountIsolation !== "require" && app.config.security.egress.mode !== "all-sandboxed";
  if (said) {
    if (!usable || !eligible()) return { execution: last, notice: `${nameForOthers(app, OWNER)}说了这一轮用他的${method.name}，但他的登录在这里用不了。` };
    const text = `${nameForOthers(app, OWNER)}在会话里说了这一轮用他的${method.name}；这次用他的登录运行 ${display}。`;
    return ownerRun(ctx, entry, args, display, eligible, runSignal, isolated, last, reason, "本人在会话里说这一轮用他的登录", text);
  }
  const refreshing = reason !== "denied" && credentialRefreshPending(requester, method, credentialHold(app, requester, kind));
  if (!refreshing) inviteCredential(app, requester, method, reason, { command: display, applyUrl, covered: usable });
  const asked = refreshing ? "omem 正在自动续签" : reason === "denied" ? (applyUrl ? "已把申请链接发给他" : "") : `已提醒他授权${method.name}`;
  if (!usable || !eligible()) {
    return { execution: last, notice: `${name}${REASON_TEXT[reason]}${method.name}${reason === "none" ? "登录" : ""}${asked ? "，" + asked : ""}。` };
  }
  const text = `${name}${REASON_TEXT[reason]}${method.name}${reason === "none" ? "登录" : ""}${asked ? "，" + asked : ""}；这次用${nameForOthers(app, OWNER)}的${method.name}运行 ${display}。`;
  return ownerRun(ctx, entry, args, display, eligible, runSignal, isolated, last, reason, "发起人的登录查不到，用本人的登录兜底", text);
}

/** A member's read-only command on the owner's login: in the owner's environment the run has, or through omem. */
async function ownerRun(ctx: Caller, entry: Entry, args: string[], display: string, eligible: () => boolean, runSignal: AbortSignal,
  isolated: boolean, last: Execution | undefined, reason: keyof typeof REASON_TEXT, why: string, text: string) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER, { method, command } = entry, { kind } = method, name = userName(app, requester);
  if (!isolated) {
    // The command runs right after this answer, in the owner's environment this run already has.
    const detail = { runId, holder: OWNER, command: command.name, argsHash: digest(args), resource: commandResource(command, args) ?? null, reason: why };
    audit(app, requester, "credentials.command", kind, detail);
    addRunEvent(app, runId, "status", { ...detail, text });
    return { notice: text, ownerHome: true };
  }
  const ran = await runWith(ctx, entry, args, OWNER, eligible, runSignal, { reason: why, text, audited: "credentials.command" });
  if (!ran || ran === "unavailable") return { execution: last, notice: `无法在${nameForOthers(app, OWNER)}的环境中执行此命令` };
  if (ran.aborted) return { execution: ran.execution, notice: text };
  const outcome: { reason?: string; applyUrl?: string | null } =
    await credentialOutcome(app, OWNER, runId, { command: command.name, args, code: ran.execution.code, output: ran.output });
  if (outcome.reason !== "denied") return { execution: ran.execution, notice: text };
  // The owner's login has no access either: the requester is told where to apply with his own account.
  const url = outcome.applyUrl ?? null;
  if (url) inviteCredential(app, requester, method, "denied", { command: display, applyUrl: url, covered: false, ownerDenied: true, loggedIn: reason === "denied" });
  return { execution: ran.execution, notice: `${text}${nameForOthers(app, OWNER)}的${method.name}也没有这个资源的权限` +
    (url ? `；已把申请链接发给${name}，他用自己的${method.name}登录后去申请` : "，资源服务没有给申请链接") + "。把没查到的和要申请什么告诉对方。" };
}

/**
 * A member's write command that his own login was refused for, run again as it was: the owner decides on
 * a card whether it runs on his login this once (credential-confirm.ts confirmOwnerWrite). Read-only
 * commands go through fallbackExecution instead; nothing here is remembered beyond the one call.
 */
async function ownerWriteExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean, runSignal: AbortSignal, executor: boolean) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER, { method, command } = entry, { kind } = method;
  const name = userName(app, requester), owner = nameForOthers(app, OWNER);
  const isolated = ctx.commandHomeUser === requester || executor;
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) && ownerFallback(app, ctx);
  if (!availableLogin(app, OWNER, kind) || app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed")
    return { decision: "deny" as const, message: `${name}没有权限执行这条写操作，${owner}的${method.name}在这里也用不了；请${name}自己申请权限` };
  const yes = await confirmOwnerWrite(app, runId, requester, method.name, commandLine(command.name, args), AbortSignal.any([runSignal, method.signal]));
  if (!eligible()) return { decision: "deny" as const, message: "运行或设置已变化，这条命令没有执行" };
  if (!yes) return { decision: "deny" as const, message: `${owner}没有批准用他的${method.name}执行，这条命令没有执行；请${name}自己申请权限，之后再用他自己的登录执行` };
  clearDeniedWrite(requester, kind, args);
  const reason = "发起人没有权限，本人批准用他的登录执行这一次写操作";
  const text = `${name}没有权限；${owner}批准，这次用他的${method.name}运行 ${display}。`;
  const detail = { runId, holder: OWNER, command: command.name, argsHash: digest(args), resource: commandResource(command, args) ?? null, reason };
  if (!isolated) {
    // The command runs right after this answer, in the owner's environment this run already has.
    audit(app, requester, "credentials.owner-write", kind, detail);
    addRunEvent(app, runId, "status", { ...detail, text });
    return { notice: text, ownerHome: true };
  }
  const ran = await runWith(ctx, entry, args, OWNER, eligible, runSignal, { reason, text, audited: "credentials.owner-write", ownerApproved: true });
  if (!ran || ran === "unavailable") return { decision: "deny" as const, message: `无法在${owner}的环境中执行这条命令` };
  if (!ran.aborted) await credentialOutcome(app, OWNER, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, false);
  return { execution: ran.execution, notice: text };
}

const OUTCOME_TEXT: Record<string, string> = { denied: "没有这个资源的权限", expired: "登录已过期", unauthenticated: "需要重新登录" };

/** A borrowed-AI run (borrowedAiLogin) without an executor whose requester has a usable login: the command runs with it, nothing else. */
async function requesterExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean, runSignal: AbortSignal) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER, { method, command } = entry, name = userName(app, requester);
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) && borrowedAiLogin(ctx) &&
    usableCredential(app, requester, method.kind);
  const ran = await runWith(ctx, entry, args, requester, eligible, runSignal, { reason: "这一轮的 AI 借用本人的登录，命令用发起人自己的登录",
    text: `这一轮的 AI 借用${nameForOthers(app, OWNER)}的登录；${display} 用${name}自己的${method.name}运行。`, audited: "credentials.command" });
  if (ran === "unavailable") return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这条命令没有执行` };
  if (!ran) return { decision: "deny" as const, message: `无法用${name}自己的${method.name}运行这条命令` };
  if (ran.aborted) return { execution: ran.execution };
  const result: { reason?: string; applyUrl?: string | null; notice?: string } =
    await credentialOutcome(app, requester, runId, { command: command.name, args, code: ran.execution.code, output: ran.output });
  const reason = result.reason && OUTCOME_TEXT[result.reason];
  const notice = reason ? reason + (result.applyUrl ? "，可前往 " + result.applyUrl : "") + "。" + (result.notice ?? "") : undefined;
  return { execution: ran.execution, notice };
}

/**
 * A borrowed-AI run whose requester has no usable login: as when his own run's command reports "not
 * logged in" (credential-outcome.ts), omem starts his login and the conversation goes on once it works;
 * a run without a conversation only reminds him (once a day). The command does not run.
 */
function askForLogin(ctx: Caller, entry: Entry, display: string) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER, { method } = entry, name = userName(app, requester);
  if (credentialRefreshPending(requester, method, credentialHold(app, requester, method.kind)))
    return `${name}的${method.name}正在自动续签，这条命令没有执行；不要让对方重新登录，稍后原样重试`;
  const waits = canStartLogin(app, requester, method) && waitForCredential(app, requester, method.kind, runId, requester);
  if (waits) {
    startCredentialLogin(app, requester, method.kind, `运行 ${display} 要用你自己的${method.name}，你还没有在 omem 里授权${method.name}。`)
      .catch(() => { /* Reported to them by the login itself. */ });
    return `${name}没有可用的${method.name}登录，这条命令没有执行。已把登录链接发给${name}，授权完成后这段对话会自动接着做；` +
      "不要自己发起登录，也不要为等授权设唤醒或轮询，先把这次没做成的告诉对方";
  }
  inviteCredential(app, requester, method, "none", { command: display, applyUrl: null, covered: false });
  return `${name}没有可用的${method.name}登录，这条命令没有执行，已提醒${name}授权`;
}

/**
 * A rule's run that switched to a member who agreed (rules/run-as.ts, act_as): a declared command runs
 * on that member's login in their account sandbox, whatever it does — they agreed to this rule using
 * their identity. Never falls back to the owner's login: without theirs it is refused and they are asked
 * to log in (the run goes on once they do, credential-wait.ts).
 */
export async function memberExecution(ctx: Caller, entry: Entry, args: string[], member: string, ruleId: string,
  live: () => boolean, runSignal: AbortSignal, stillConsented: () => boolean) {
  const { app, runId } = ctx, { method, command } = entry, name = userName(app, member);
  const display = [command.name, ...commandWords(args)].join(" ");
  if (!sandboxSupport().ok) return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这次跳过他` };
  if (!usableCredential(app, member, method.kind)) {
    if (credentialRefreshPending(member, method, credentialHold(app, member, method.kind)))
      return { decision: "deny" as const, message: `${name}的${method.name}正在自动续签；这次跳过他` };
    inviteCredential(app, member, method, "none", { command: display, applyUrl: null, covered: false });
    return { decision: "deny" as const, message: `${name}没有可用的${method.name}登录，已提醒他授权；这次跳过他` };
  }
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, member)) && stillConsented();
  const ran = await runWith(ctx, entry, args, member, eligible, runSignal,
    { reason: `规则以${name}的身份运行（他已同意）`, text: `以${name}的${method.name}运行 ${display}。`, audited: "credentials.command" });
  if (!ran || ran === "unavailable") return { decision: "deny" as const, message: `无法在${name}的环境中执行这条命令` };
  let notice: string | undefined;
  if (!ran.aborted) {
    const result = await credentialOutcome(app, member, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, true, true);
    notice = (result as { notice?: string }).notice;
  }
  audit(app, member, "rule.run-as.command", ruleId, { runId, command: command.name, argsHash: digest(args) });
  return { decision: "allow" as const, execution: ran.execution, notice };
}

/**
 * Called only after the command gate allows the original argv in this run. Never called from an outcome report.
 * In a borrowed-AI run (borrowedAiLogin) it always answers with an execution, a deny, `executor` (the run's
 * executor runs it as the requester) or `ownerHome` (the owner fallback lets the command run in the owner's
 * environment the run already has); never leaves the command to run on whatever login the agent's environment holds.
 */
export async function credentialExecution(ctx: ToolContext, entry: Entry, args: string[], live: () => boolean, runSignal: AbortSignal, executor = false, cwd = "") {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER;
  const { method, command } = entry, { kind } = method;
  if (!runId || !live() || !activeUser(findUser(app, requester))) return;
  const caller: Caller = { ...ctx, runId, commandCwd: cwd };
  const parsed = credentialArgs(args);
  const words = commandWords(args);
  // A declared match, or the plugin's call-time decision for calls a declaration cannot list (shown by its first
  // words). Only a member's call asks the plugin: the owner's own runs need it for nothing but rare lending.
  const readOnly = command.readOnly?.find(parsed.matches) ?? (requester !== OWNER && command.readOnlyCall && await readOnlyCredentialCall(app, method, command.readOnlyCall,
    { command: command.name, argv: [...args], cwd: "", member: requester, runId }) ? { subcommand: words } : undefined);
  const said = ownerSaid(app, runId, requester);
  const borrowed = borrowedAiLogin(ctx);
  if (!readOnly && requester !== OWNER && deniedWrite(requester, kind, args) && ownerFallback(app, ctx))
    return ownerWriteExecution(caller, entry, args, [command.name, ...words].join(" "), live, runSignal, executor);
  if (!readOnly && !borrowed) return;
  const display = [command.name, ...(readOnly ? readOnly.subcommand ?? [] : words)].join(" ");
  if (readOnly && ownerFallback(app, ctx, said)) return fallbackExecution(caller, entry, args, display, live, runSignal, executor);
  if (borrowed && usableCredential(app, requester, kind)) {
    // A sandboxed run streams it through the run's executor as the requester (command-executor.ts):
    // his login, the run's workspace and stdin. Elsewhere omem runs it on his login in a throwaway directory.
    if (executor && ctx.commandSandbox) return { executor: true as const };
    return requesterExecution(caller, entry, args, display, live, runSignal);
  }
  const lent = readOnly && (ctx.commandHomeUser === requester || borrowed) && !usableCredential(app, requester, kind)
    ? await lendExecution(caller, entry, args, parsed, display, live, runSignal) : undefined;
  if (!borrowed || !live() || lent && ("decision" in lent || "execution" in lent && lent.execution)) return lent;
  const notice = lent && "notice" in lent ? lent.notice : undefined;
  return { decision: "deny" as const, message: [notice, askForLogin(caller, entry, display)].filter(Boolean).join("；") };
}

/** A read-only command of a requester without a usable login, on another holder's login (credentials.lending). */
async function lendExecution(ctx: Caller, entry: Entry, args: string[], parsed: ReturnType<typeof credentialArgs>,
  display: string, live: () => boolean, runSignal: AbortSignal) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER;
  const { method, command } = entry, { kind } = method;
  const resource = commandResource(command, args, parsed);
  if (!resource || !method.precheck) return;
  const denied = knownAccess(app, kind, resource, requester);
  if (denied?.allowed === 0) return { notice: "没有这个资源的权限" + (denied.apply_url ? "，可前往 " + denied.apply_url : "") };
  if (app.config.credentials.lending === "off") return;
  const mode = app.config.credentials.lending;
  const candidates = () => sharedHolders(app, requester, kind, 2, resource, mode === "auto");
  const holders = candidates();
  let last: Execution | undefined;
  for (const holder of holders) {
    const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) &&
      app.config.credentials.lending === mode && !usableCredential(app, requester, kind) &&
      availableLogin(app, holder.id, kind) && candidates().some(u => u.id === holder.id && (u.shared || !holder.shared)) &&
      knownAccess(app, kind, resource, requester)?.allowed !== 0;
    if (!eligible()) continue;
    const owner = holder.id === OWNER;
    if (owner && (app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed")) continue;
    if (!owner && !sandboxSupport().ok) continue;
    const permission = await checkAccess(app, requester, runId, method, holder.id, requester, resource, { name: command.name, args: [...args] });
    if (permission?.allowed !== true || permission.verifiedRead !== true) {
      const url = applicationUrl(permission?.applyUrl);
      return { execution: last, notice: url ? "可前往 " + url + " 申请权限" : undefined };
    }
    if (!eligible()) continue;
    if (mode === "confirm" || !holder.shared) {
      const consent = await confirmCredential(app, runId, requester, holder.id, kind, resource, commandLine(command.name, args),
        AbortSignal.any([runSignal, method.signal]));
      if (!consent) {
        const url = recentApplicationUrl(app, kind, resource);
        return { decision: "deny" as const, message: "持有人没同意" + (url ? "，可前往 " + url + " 申请权限" : "") };
      }
    }
    const reason = "发起人缺少有效登录，资源服务已确认读取权";
    const ran = await runWith({ ...ctx, runId }, entry, args, holder.id, eligible, runSignal,
      { reason, text: `使用${holder.name}的${method.name}运行 ${display} 读取 ${resource}。原因是${reason}。`, audited: "credentials.command" });
    if (ran === "unavailable") continue;
    if (!ran) return { execution: last, notice: "无法在出借人的环境中执行此命令" };
    last = ran.execution;
    if (ran.aborted) break;
    const result = await credentialOutcome(app, holder.id, runId, { command: command.name, args, code: last.code, output: ran.output });
    if (!("reason" in result) || result.reason === "failed") break;
  }
  return { execution: last };
}

/**
 * For a member's run with local tools: whose login the declared commands use is omem's call, so the
 * agent runs them as they are instead of switching profiles or starting a login for the member itself.
 */
export function commandLoginNote(app: App, userId: string) {
  if (userId === OWNER) {
    const startable = credentialMethods().filter(m => m.ownerLogin).flatMap(m => m.provides.commands.map(c => c.name));
    if (!startable.length) return "";
    return `- 命令行登录：${[...new Set(startable)].join("、")} 报没登录或登录过期时，omem 自己发起官方登录、把链接发给${userName(app, OWNER)}，授权后这段对话会自动接着做（输出里以 [omem] 开头的行会说明）。不要自己发起这些命令的登录，也不要为等授权设唤醒或轮询\n`;
  }
  const names = [...new Set(credentialMethods().flatMap(m => m.provides.commands.map(c => c.name)))];
  if (!names.length) return "";
  const who = userName(app, userId), owner = nameForOthers(app, OWNER);
  const fallback = app.config.credentials.ownerFallback && app.config.credentials.lending === "auto"
    ? `只读命令在${who}自己的登录查不到（没登录、过期、没权限）时，omem 会提醒他授权，并在同一条命令里改用${owner}的登录接着查`
    : `${who}自己没有可用登录时，只读命令由 omem 按出借设置决定能不能借别人的`;
  return `- 命令行登录：${names.join("、")} 用谁的登录由 omem 决定，直接运行即可，和这一轮的 AI 用谁的登录无关；不要自己换 profile、配置文件或令牌，不要自己发起这些命令的登录，也不要为此让${who}去授权或接入 AI 账号。${fallback}；写操作等其余子命令只用${who}自己的登录，他没登录时 omem 把登录链接发给他、授权后接着做；输出里以 [omem] 开头的行会说明这次用了谁的登录、为什么\n`;
}
