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
import { recentApplicationUrl, applicationUrl, checkAccess, knownAccess, lendingHolders } from "./credential-access.ts";
import { borrowedAiLogin, clearDeniedWrite, commandResource, commandWords, credentialArgs, credentialCommand, credentialOutcome, deniedWrite, reportable, takeOwnerLent, type CommandTrouble } from "./credential-outcome.ts";
import { commandStateRels, credentialMethods } from "./credential-registry.ts";
import { availableLogin, readOnlyCredentialCall, canStartLogin, credentialHold, credentialMemberEnv, memberCommandLogin, credentialRefreshPending, inviteCredential, startCredentialLogin, usableCredential } from "./credentials.ts";
import { waitForCredential } from "./credential-wait.ts";
import { launchRun } from "./egress-run.ts";
import { decide, digest, operationWho } from "./operation-policy.ts";
import { ownRun } from "./own-run.ts";
import { addRunEvent, getRun } from "./runs.ts";
import { sandboxSupport } from "./sandbox.ts";
import { captureTapeFiles, watchTapeFiles } from "../evals/tape-files.ts";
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
    const size = limit < 1024 * 1024 ? `${Math.round(limit / 1000)} KB` : `${Math.round(limit / 1024 / 1024)} MB`;
    const err = cut ? Buffer.concat([stderr(), Buffer.from(`\n[omem] 输出超过 ${size}，前面的部分没有保留；把结果写进文件再读\n`)]) : stderr();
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
  runSignal: AbortSignal, event?: { reason: string; text: string; audited?: string; ownerApproved?: boolean; holderApproved?: boolean }): Promise<Ran | "unavailable" | undefined> {
  const { app, runId } = ctx, { method, command } = entry, owner = holder === OWNER;
  if (!owner && !sandboxSupport().ok) return "unavailable";
  const signal = AbortSignal.any([runSignal, method.signal, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000)]);
  const start = (cwd: string) => {
    if (!eligible()) throw new Error("出借设置或运行已变化");
    const rule = decide(app, { kind: "command", executable: command.name, argv: args, cwd }, { ...operationWho(ctx), member: holder });
    // The requester's own login: the command gate already decided this command for him, an approval included.
    // Or the owner approved this very call on his own login (ownerWriteExecution), or the holder did on a card (approvedExecution).
    const approved = rule.action === "approve" && (holder === (ctx.userId ?? OWNER) || owner && !!event?.ownerApproved || !!event?.holderApproved);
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
    const login = command.memberCommandEnv ? await memberCommandLogin(app, holder, method, command, args, signal) : {};
    const account = owner ? undefined : { ...localAccount(app, holder, method.kind), masked: [], env: { ...credentialMemberEnv(app, holder, method), ...login },
      borrowed: { state: commandStateRels(command), dirs: [] } };
    const profile = { ...catalogProfile({ id: method.kind, name: method.name, command: command.name }), ownAccount: account };
    const ownBox = owner && app.config.agents.ownSandbox.mode !== "off" ? ownRun(app, profile, cwd, false, undefined, { kind: null, credentialState: commandStateRels(command) }).box : undefined;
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

/** The gate already decided this call without using approvals or lending. The agent's cwd never mounts here. */
export async function evaluationExecution(ctx: Caller, entry: Entry, args: string[], eligible: () => boolean, runSignal: AbortSignal) {
  const { app, runId } = ctx, { method, command } = entry;
  const signal = AbortSignal.any([runSignal, method.signal, AbortSignal.timeout(COMMAND_TIMEOUT_SEC * 1000)]);
  const allowed = () => !signal.aborted && eligible() && availableLogin(app, OWNER, method.kind);
  if (!allowed()) return null;
  const scratch = mkdtempSync(join(tmpdir(), "omem-eval-command-"));
  try {
    const cwd = realpathSync(scratch);
    const files = watchTapeFiles(args, cwd);
    const profile = catalogProfile({ id: method.kind, name: method.name, command: command.name });
    const check = (cwd: string) => {
      const { action } = decide(app, { kind: "command", executable: command.name, argv: args, cwd }, operationWho(ctx));
      if (!allowed() || (action !== "allow" && action !== "log")) throw new Error("操作规则或登录已变化");
    };
    let child: ChildProcess & Pick<ChildProcessWithoutNullStreams, "stdout" | "stderr">;
    if (app.config.agents.ownSandbox.mode !== "off") {
      const own = ownRun(app, profile, cwd, false, undefined, { kind: null, credentialState: commandStateRels(command) }).box;
      if (!own) return null;
      const commandSandbox = { profile, own, workspace: { rw: [cwd], ro: [] } };
      child = (await collectedExecution({ ...ctx, commandSandbox }, { command: command.name, args, cwd }, command, method, signal, check)).child;
      child.stdin?.end();
    } else {
      const baseEnv = commandEnv(true, gatePaths(app.home).guarded);
      baseEnv.TMPDIR = baseEnv.TEMP = baseEnv.TMP = cwd;
      for (const key of command.loginEnv ?? []) if (process.env[key] !== undefined) baseEnv[key] = process.env[key];
      child = await launchRun(profile, { app, runId, source: "executor", context: ctx, signal }, () => {
        check(cwd);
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

/**
 * `prior`: his own login already ran this command and the agent read why it failed (report_command_trouble):
 * go on from there without running it on his login again.
 */
async function fallbackExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean, runSignal: AbortSignal, executor: boolean,
  prior?: CommandTrouble) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER, { method, command } = entry, { kind } = method;
  const said = ownerSaid(app, runId, requester);
  // In a run that borrows the owner's HOME the command would otherwise just run with the owner's login.
  // A sandboxed run cannot: its wrapper only runs credential commands through the executor, which
  // keeps the run's own identity, so the owner's login answers here as in an isolated run.
  const ownHome = ctx.commandHomeUser === requester, isolated = ownHome || executor;
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) && ownerFallback(app, ctx, said && ownerSaid(app, runId, requester));
  const name = userName(app, requester);
  let last: Execution | undefined, reason: keyof typeof REASON_TEXT = prior?.reason ?? "none", applyUrl: string | null = prior?.applyUrl ?? null;
  if (!said && !prior && usableCredential(app, requester, kind)) {
    const own = await runWith(ctx, entry, args, requester, eligible, runSignal,
      { reason: "发起人自己的登录", text: `使用${name}自己的${method.name}运行 ${display}。` });
    if (own && own !== "unavailable") {
      last = own.execution;
      if (own.aborted || !eligible()) return { execution: last };
      const result = await credentialOutcome(app, requester, runId, { command: command.name, args, code: last.code, output: own.output }, false);
      if (!result.reason || result.reason === "failed") return { execution: last, notice: result.notice };
      reason = result.reason;
      applyUrl = result.applyUrl ?? null;
    } else if (ownHome) return { notice: `无法用${name}自己的${method.name}运行这条命令` };
    // Not isolated and his login cannot be started here: the owner's login below still answers.
  }
  const resource = lendResource(entry, args);
  if (resource && reason === "denied" && !said)
    return lendExecution(ctx, entry, args, resource, display, live, runSignal, { denied: true, last, applyUrl });
  const ownerEligible = () => eligible() && (said || sharesWith(credentialHold(app, OWNER, kind), requester)) && availableLogin(app, OWNER, kind) &&
    app.config.agents.accountIsolation !== "require" && app.config.security.egress.mode !== "all-sandboxed";
  const usable = ownerEligible() && (said || !resource || knownAccess(app, kind, resource, OWNER)?.allowed !== 0);
  if (said) {
    if (!usable || !eligible()) return { execution: last, notice: `${nameForOthers(app, OWNER)}说了这一轮用他的${method.name}，但他的登录在这里用不了。` };
    const text = `${nameForOthers(app, OWNER)}在会话里说了这一轮用他的${method.name}；这次用他的登录运行 ${display}。`;
    return ownerRun(ctx, entry, args, display, ownerEligible, runSignal, isolated, last, reason, "本人在会话里说这一轮用他的登录", text);
  }
  const refreshing = reason !== "denied" && credentialRefreshPending(requester, method, credentialHold(app, requester, kind));
  if (!refreshing) inviteCredential(app, requester, method, reason, { command: display, applyUrl, covered: usable });
  const asked = refreshing ? "omem 正在自动续签" : reason === "denied" ? (applyUrl ? "已把申请链接发给他" : "") : `已提醒他授权${method.name}`;
  if (!usable || !eligible()) {
    const loan = resource && eligible() ? await lendExecution(ctx, entry, args, resource, display, live, runSignal,
      { denied: false, skip: OWNER, last, applyUrl }) : undefined;
    return loan && (loan.execution || loan.decision || loan.notice) ? loan
      : { execution: last, notice: `${name}${REASON_TEXT[reason]}${method.name}${reason === "none" ? "登录" : ""}${asked ? "，" + asked : ""}。` };
  }
  const text = `${name}${REASON_TEXT[reason]}${method.name}${reason === "none" ? "登录" : ""}${asked ? "，" + asked : ""}；这次用${nameForOthers(app, OWNER)}的${method.name}运行 ${display}。`;
  return ownerRun(ctx, entry, args, display, ownerEligible, runSignal, isolated || !!resource, last, reason, "发起人的登录查不到，用本人的登录兜底", text,
    resource ? { resource, live, eligible } : undefined);
}

/** A member's read-only command on the owner's login: in the owner's environment the run has, or through omem. */
async function ownerRun(ctx: Caller, entry: Entry, args: string[], display: string, eligible: () => boolean, runSignal: AbortSignal,
  isolated: boolean, last: Execution | undefined, reason: keyof typeof REASON_TEXT, why: string, text: string,
  next?: { resource: string; live: () => boolean; eligible: () => boolean }) {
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
  const outcome = await credentialOutcome(app, OWNER, runId, { command: command.name, args, code: ran.execution.code, output: ran.output });
  if (outcome.reason !== "denied" && outcome.reason !== "unauthenticated" && outcome.reason !== "expired")
    return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" ") };
  let url = outcome.applyUrl ?? null;
  if (next?.eligible()) {
    const loan = await lendExecution(ctx, entry, args, next.resource, display, next.live, runSignal,
      { denied: reason === "denied", skip: OWNER, limit: 1, applyUrl: url });
    if (loan.execution) return loan;
    url ??= recentApplicationUrl(app, kind, next.resource) ?? null;
  }
  if (outcome.reason !== "denied") return { execution: ran.execution, notice: text + `${nameForOthers(app, OWNER)}的登录也不可用。` };
  if (url) inviteCredential(app, requester, method, "denied", { command: display, applyUrl: url, covered: false, ownerDenied: true, loggedIn: reason === "denied" });
  return { execution: ran.execution, notice: `${text}${nameForOthers(app, OWNER)}的${method.name}也没有这个资源的权限` +
    (url ? `；已把申请链接发给${name}，他用自己的${method.name}登录后去申请` : "，资源服务没有给申请链接") + "。把没查到的和要申请什么告诉对方。" };
}

/**
 * A member's write command that his own login was refused for, run again as it was: the owner decides on
 * a card whether it runs on his login this once (credential-confirm.ts confirmOwnerWrite). Read-only
 * commands go through fallbackExecution instead; nothing here is remembered beyond the one call.
 */
/**
 * The line a command gate card to the owner adds when that call, run again, would ask him to lend his login
 * (a member's write his own login was refused for): approving the card then also lends it (takeOwnerLent).
 */
export function ownerLendLine(app: App, ctx: ToolContext, command: string, args: string[]): string | null {
  const requester = ctx.userId ?? OWNER;
  const entry = requester === OWNER ? null : credentialCommand(command, args);
  if (!entry) return null;
  const { kind, name } = entry.method;
  if (!deniedWrite(requester, kind, args) || !ownerFallback(app, ctx) || !availableLogin(app, OWNER, kind)
    || app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed") return null;
  return `${userName(app, requester)}自己的${name}没有权限执行它：批准就用你的${name}执行这一次（记进审计），下次再要还会问你。`;
}

async function ownerWriteExecution(ctx: Caller, entry: Entry, args: string[], display: string, live: () => boolean, runSignal: AbortSignal, executor: boolean) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER, { method, command } = entry, { kind } = method;
  const name = userName(app, requester), owner = nameForOthers(app, OWNER);
  const isolated = ctx.commandHomeUser === requester || executor;
  const eligible = () => live() && !method.signal.aborted && activeUser(findUser(app, requester)) && ownerFallback(app, ctx);
  if (!availableLogin(app, OWNER, kind) || app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed")
    return { decision: "deny" as const, message: `${name}没有权限执行这条写操作，${owner}的${method.name}在这里也用不了；请${name}自己申请权限` };
  // Already lent on the command gate's card for this very call: no second card.
  const yes = takeOwnerLent(runId, args) || await confirmOwnerWrite(app, runId, requester, method.name, commandLine(command.name, args), AbortSignal.any([runSignal, method.signal]));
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
  const outcome = ran.aborted ? {} : await credentialOutcome(app, OWNER, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, false);
  return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" ") };
}

/**
 * A call someone approved on a card in the business chat (request_command_approval) and that runs on his
 * own login: the gate has checked the approval, his login and the rules for him (command-gate.ts
 * usePreRequest). His sharing setting does not matter here: his click on this exact call is his consent
 * for this one call. Never falls back to another login.
 */
export async function approvedExecution(ctx: ToolContext, entry: Entry, args: string[], holder: string, live: () => boolean, runSignal: AbortSignal, cwd = "") {
  const { app, runId } = ctx, { method, command } = entry, name = nameForOthers(app, holder);
  if (!runId) return { decision: "deny" as const, message: "这条命令不在运行里，没有执行" };
  const display = [command.name, ...commandWords(args)].join(" ");
  const eligible = () => live() && !method.signal.aborted && (holder === OWNER || activeUser(findUser(app, holder))) &&
    (holder === OWNER ? availableLogin(app, OWNER, method.kind) : usableCredential(app, holder, method.kind));
  const reason = `按 ${name} 在群里的批准，用 ${name} 的登录执行`;
  const ran = await runWith({ ...ctx, runId, commandCwd: cwd }, entry, args, holder, eligible, runSignal,
    { reason, text: `${reason} ${display}。`, audited: "credentials.command", ownerApproved: holder === OWNER, holderApproved: true });
  if (ran === "unavailable") return { decision: "deny" as const, message: `这台机器不能在${name}的账号环境里运行命令（需要沙箱），这条命令没有执行` };
  if (!ran) return { decision: "deny" as const, message: `无法用${name}的${method.name}运行这条命令，没有执行` };
  if (ran.aborted) return { decision: "allow" as const, execution: ran.execution, notice: reason };
  const result: { reason?: string; applyUrl?: string | null; notice?: string } =
    await credentialOutcome(app, holder, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, false);
  const failed = result.reason && OUTCOME_TEXT[result.reason];
  return { decision: "allow" as const, execution: ran.execution, notice: reason + (failed ? `；${name}的登录${failed}${result.applyUrl ? "，可前往 " + result.applyUrl : ""}` : "") +
    (result.reason === "failed" && result.notice ? "；" + result.notice : "") };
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
  const result = await credentialOutcome(app, requester, runId, { command: command.name, args, code: ran.execution.code, output: ran.output });
  const resource = lendResource(entry, args);
  if (resource && result.reason === "denied" && app.config.credentials.lending !== "off")
    return lendExecution(ctx, entry, args, resource, display, live, runSignal, { denied: true, last: ran.execution, applyUrl: result.applyUrl });
  const reason = result.reason && OUTCOME_TEXT[result.reason];
  const notice = reason ? reason + (result.applyUrl ? "，可前往 " + result.applyUrl : "") + "。" + (result.notice ?? "") : result.notice;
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
    notice = result.notice;
  }
  audit(app, member, "rule.run-as.command", ruleId, { runId, command: command.name, argsHash: digest(args) });
  return { decision: "allow" as const, execution: ran.execution, notice };
}

/** Only the declared argv and a concrete resource with a live precheck can enter the shared path. */
export function lendResource({ method, command }: Entry, args: string[], parsed = credentialArgs(args)) {
  if (!method.signal.aborted && method.precheck && command.readOnly?.some(parsed.matches)) return commandResource(command, args, parsed);
}

/** A read as the plugin declares it (readOnly), or as its readOnlyCall judges a member's call. */
async function readOnlyCall({ app, runId, userId = OWNER }: ToolContext, { method, command }: Entry, args: string[], parsed = credentialArgs(args)) {
  return command.readOnly?.find(parsed.matches) ?? (userId !== OWNER && command.readOnlyCall && await readOnlyCredentialCall(app, method, command.readOnlyCall,
    { command: command.name, argv: [...args], cwd: "", member: userId, runId: runId ?? "" }) ? { subcommand: commandWords(args) } : undefined);
}

/**
 * The agent read why a credential command of this run failed (report_command_trouble, credential-report.ts) where
 * the plugin's outcomes recognized nothing. The host does what it does when the outcomes say so for that execution:
 * credentialOutcome with the agent's verdict (expire the login and start it or remind, record the denial with the
 * apply link, mark a member's denied write for the owner's approval), then, for a member's read on his own login,
 * the owner fallback (fallbackExecution, as if his login had just answered so) or, without it, the lending retry the
 * command wrapper would ask for (retryDenied). On someone else's login (a fallback or a loan) only the denial is
 * recorded for that holder and the apply link sent to the requester: a borrower's run never expires a lender's login.
 */
export async function reportedFailure(ctx: ToolContext & { runId: string }, entry: Entry, args: string[], trouble: CommandTrouble,
  executed: { holder: string; command: string; code: number; output: string; remind: boolean; onBehalf: boolean }, live: () => boolean, runSignal: AbortSignal) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER, { method, command } = entry;
  const own = executed.holder === requester && !executed.onBehalf, member = requester !== OWNER && !actingAs(runId);
  const readOnly = await readOnlyCall(ctx, entry, args);
  const display = [command.name, ...(readOnly ? readOnly.subcommand ?? [] : commandWords(args))].join(" ");
  const lendable = trouble.reason === "denied" && app.config.credentials.lending !== "off" && !!lendResource(entry, args) && !actingAs(runId);
  // A rule's run as a member who agreed (act_as) never falls back or lends: his own login's outcome only.
  const path = executed.onBehalf ? "none" : !own ? "others" : member && readOnly && ownerFallback(app, ctx, ownerSaid(app, runId, requester)) ? "fallback"
    : member && lendable && (reportable(ctx) || borrowedAiLogin(ctx)) ? "lend" : requester === OWNER && lendable ? "again" : "none";
  // The fallback reminds him itself (with the owner's answer in the same message), as when it runs his login.
  const outcome = await credentialOutcome(app, executed.holder, runId, { command: executed.command, args, code: executed.code, output: executed.output },
    path === "fallback" ? false : executed.remind, executed.onBehalf, trouble);
  const caller: Caller = { ...ctx, runId };
  let follow: { execution?: Execution; notice?: string; message?: string } | undefined;
  if (path === "fallback") follow = await fallbackExecution(caller, entry, args, display, live, runSignal, true, trouble);
  else if (path === "lend") {
    // What the command wrapper asks for after a denial it was told about (retryDenied): lending only, never his login again.
    const loan = await credentialExecution(ctx, entry, args, live, runSignal, false, "", true);
    follow = loan && !("executor" in loan) ? loan : undefined;
  }
  else if (path === "again") follow = { notice: "需要继续查时，可原样再运行一次；omem 会按设置尝试借用有权限的登录。" };
  else if (path === "others" && trouble.reason === "denied" && trouble.applyUrl && requester !== OWNER)
    inviteCredential(app, requester, method, "denied", { command: display, applyUrl: trouble.applyUrl, covered: false,
      ownerDenied: executed.holder === OWNER, loggedIn: usableCredential(app, requester, method.kind) });
  return { outcome, follow, holder: executed.holder };
}

/** Called only after the command gate allows the original argv in this run. */
export async function credentialExecution(ctx: ToolContext, entry: Entry, args: string[], live: () => boolean, runSignal: AbortSignal, executor = false, cwd = "", retryDenied = false) {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER;
  const { method, command } = entry, { kind } = method;
  if (!runId || !live() || !activeUser(findUser(app, requester))) return;
  const caller: Caller = { ...ctx, runId, commandCwd: cwd };
  const parsed = credentialArgs(args);
  const words = commandWords(args);
  const resource = lendResource(entry, args, parsed);
  const readOnly = await readOnlyCall(ctx, entry, args, parsed);
  const said = ownerSaid(app, runId, requester);
  const borrowed = borrowedAiLogin(ctx);
  if (retryDenied && (!resource || said || app.config.credentials.lending === "off"))
    return { decision: "deny" as const, message: "出借条件已变化，这次没有用别人的登录执行" };
  if (!readOnly && requester !== OWNER && deniedWrite(requester, kind, args) && ownerFallback(app, ctx))
    return ownerWriteExecution(caller, entry, args, [command.name, ...words].join(" "), live, runSignal, executor);
  if (!readOnly && !borrowed) return;
  const display = [command.name, ...(readOnly ? readOnly.subcommand ?? [] : words)].join(" ");
  const missing = !availableLogin(app, requester, kind);
  if (resource && (reportable(ctx) || borrowed) && !said) {
    const denied = knownAccess(app, kind, resource, requester);
    if (denied?.allowed === 0 && app.config.credentials.lending !== "off") {
      if (missing) inviteMissingLogin(caller, entry, display);
      const loan = await lendExecution(caller, entry, args, resource, display, live, runSignal, { denied: true, applyUrl: denied.apply_url });
      if (!loan.execution && missing) rememberMissingLogin(caller, entry);
      return loan;
    }
  }
  if (retryDenied) return { decision: "deny" as const, message: "这次没有用别人的登录执行" };
  if (readOnly && ownerFallback(app, ctx, said)) return fallbackExecution(caller, entry, args, display, live, runSignal, executor);
  if (borrowed && !missing) {
    // Preserve this run's workspace and stdin when its own login goes through the executor.
    if (executor && ctx.commandSandbox) return { executor: true as const };
    return requesterExecution(caller, entry, args, display, live, runSignal);
  }
  const missingResource = resource ?? (readOnly && method.precheck ? commandResource(command, args, parsed) : undefined);
  if (missingResource && missing && (reportable(ctx) || borrowed) && app.config.credentials.lending !== "off") {
    const loginNotice = inviteMissingLogin(caller, entry, display);
    const loan = await lendExecution(caller, entry, args, missingResource, display, live, runSignal, { denied: false });
    if (!loan.execution) rememberMissingLogin(caller, entry);
    if (loan.decision || loan.execution) return loan;
    return borrowed ? { decision: "deny" as const, message: [loan.notice, loginNotice].filter(Boolean).join("；") }
      : { ...loan, notice: [loan.notice, loginNotice].filter(Boolean).join("；") };
  }
  if (borrowed) return { decision: "deny" as const, message: askForLogin(caller, entry, display) };
}

const sharesWith = (hold: ReturnType<typeof credentialHold>, requester: string) =>
  hold.sharing.scope === "all" || hold.sharing.scope === "members" && hold.sharing.members.includes(requester);

function inviteMissingLogin({ app, userId = OWNER }: Caller, { method }: Entry, display: string) {
  const hold = credentialHold(app, userId, method.kind);
  if (credentialRefreshPending(userId, method, hold)) return `${method.name}正在自动续签`;
  inviteCredential(app, userId, method, hold.state === "expired" ? "expired" : "none", { command: display, applyUrl: null, covered: false });
  return `发起人没有可用的${method.name}登录，请先授权`;
}

function rememberMissingLogin({ app, userId = OWNER, runId }: Caller, { method }: Entry) {
  if (!availableLogin(app, userId, method.kind) && canStartLogin(app, userId, method)) waitForCredential(app, userId, method.kind, runId, userId);
}

type Loan = { execution?: Execution; notice?: string; decision?: "deny"; message?: string };

/** No login and no permission share the candidate/consent/execution path, but verify different readers. */
async function lendExecution(ctx: Caller, entry: Entry, args: string[], resource: string, display: string,
  live: () => boolean, runSignal: AbortSignal, attempt: { denied: boolean; last?: Execution; applyUrl?: string | null; skip?: string; limit?: number }): Promise<Loan> {
  const { app, runId } = ctx, requester = ctx.userId ?? OWNER;
  const { method, command } = entry, { kind } = method;
  const { denied, last } = attempt, mode = app.config.credentials.lending;
  if (mode === "off") return { execution: last };
  const signal = AbortSignal.any([runSignal, method.signal]);
  const current = () => live() && !signal.aborted && app.config.credentials.lending === mode && activeUser(findUser(app, requester));
  function candidate(id: string) {
    const user = findUser(app, id);
    if (!activeUser(user) || user.kind !== "person" || id === attempt.skip) return;
    if (id === OWNER ? app.config.agents.accountIsolation === "require" || app.config.security.egress.mode === "all-sandboxed" : !sandboxSupport().ok) return;
    const access = knownAccess(app, kind, resource, id)?.allowed;
    if (access === 0) return;
    const hold = credentialHold(app, id, kind), shared = sharesWith(hold, requester), ready = availableLogin(app, id, kind, hold);
    if (!shared && !denied && !(mode === "auto" && access === 1)) return;
    if (!ready && (access !== 1 || !canStartLogin(app, id, method))) return;
    return { id, shared, ready };
  }
  const holders = lendingHolders(app, requester, kind, resource).flatMap(({ id }) => candidate(id) ?? []);
  // The enabled owner fallback keeps the owner's open login first, but an eligible denied read still needs precheck.
  if (ownerFallback(app, ctx)) holders.sort((a, b) => Number(b.id === OWNER && b.shared && b.ready) - Number(a.id === OWNER && a.shared && a.ready));
  let applyUrl = attempt.applyUrl, failure: Execution | undefined, confirmation = "";
  for (const holder of holders.slice(0, attempt.limit ?? 2)) {
    const status = () => {
      if (!current()) return;
      const next = candidate(holder.id);
      if (next && (!holder.shared || next.shared)) return next;
    };
    if (!status()) continue;
    if (mode === "confirm" || !holder.shared || !holder.ready) {
      if (!await confirmCredential(app, runId, requester, holder.id, kind, resource, commandLine(command.name, args), signal,
        holder.ready ? undefined : method, () => !!status())) {
        confirmation = holder.ready ? "持有人没同意" : "持有人没同意或没完成登录";
        continue;
      }
    }
    const target = denied ? holder.id : requester;
    const eligible = () => !!status()?.ready && knownAccess(app, kind, resource, target)?.allowed !== 0;
    if (!eligible()) continue;
    const permission = await checkAccess(app, requester, runId, method, holder.id, target, resource, { name: command.name, args: [...args] });
    if (permission?.allowed !== true || permission.verifiedRead !== true) {
      applyUrl ??= applicationUrl(permission?.applyUrl);
      continue;
    }
    const reason = denied ? "发起人没有这个资源的权限，资源服务已确认出借人有读取权" : "发起人缺少有效登录，资源服务已确认读取权";
    const holderName = requester === OWNER ? userName(app, holder.id) : nameForOthers(app, holder.id);
    const text = `${reason}；这次用${holderName}的${method.name}运行 ${display} 读取 ${resource}。`;
    const ran = await runWith(ctx, entry, args, holder.id, eligible, runSignal, { reason, text, audited: "credentials.command" });
    if (!ran || ran === "unavailable") continue;
    if (ran.aborted) return { execution: ran.execution, notice: text };
    const outcome = await credentialOutcome(app, holder.id, runId, { command: command.name, args, code: ran.execution.code, output: ran.output }, false);
    if (!outcome.reason || outcome.reason === "failed") return { execution: ran.execution, notice: [text, outcome.notice].filter(Boolean).join(" ") };
    applyUrl ??= outcome.applyUrl;
    failure = ran.execution;
  }
  applyUrl ??= recentApplicationUrl(app, kind, resource);
  if (current() && (denied || failure) && applyUrl)
    inviteCredential(app, requester, method, "denied", { command: display, applyUrl, covered: false });
  const link = applyUrl ? `，可前往 ${applyUrl} 申请权限` : "";
  const explanation = denied ? "发起人没有这个资源的权限，未能借到可用的登录" : failure ? "出借人的登录也没能查到" : "";
  const why = [explanation, confirmation].filter(Boolean).join("；");
  if (last || failure) return { execution: last ?? failure, notice: why + link };
  if (denied || confirmation) return { decision: "deny", message: why + link };
  return { notice: applyUrl ? `可前往 ${applyUrl} 申请权限` : undefined };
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
    ? `只读命令在${who}自己的登录查不到时，omem 会按出借设置优先用${owner}的登录接着查`
    : `${who}自己没登录或没有资源权限时，只读命令由 omem 按出借设置决定能不能借别人的`;
  return `- 命令行登录：${names.join("、")} 用谁的登录由 omem 决定，直接运行即可，和这一轮的 AI 用谁的登录无关；不要自己换 profile、配置文件或令牌，不要自己发起这些命令的登录，也不要为此让${who}去授权或接入 AI 账号。${fallback}；写操作等其余子命令只用${who}自己的登录，他没登录时 omem 把登录链接发给他、授权后接着做；输出里以 [omem] 开头的行会说明这次用了谁的登录、为什么\n`;
}
