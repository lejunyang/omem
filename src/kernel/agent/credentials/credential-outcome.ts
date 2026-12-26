import { credentialReadOnly, describeCall, describedCall, type DescribedOperation } from "../commands/operation-facts.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { run, dbBegun, dbTurn } from "../../../core/db.ts";
import { COMMAND_FULL_OUTPUT_LIMIT, COMMAND_OUTPUT_LIMIT, now } from "../../../core/util.ts";
import { ambiguousStatus, commandDocumentation, commandError, executionError, outputFrame, priorMessageDenial, resultFrame, settled } from "./command-error.ts";
import { applicationUrl, recordAccess } from "./credential-access.ts";
import { credentialMethods, type CredentialCommand, type CredentialOutcome } from "./credential-registry.ts";
import { credentialOutcomeCall } from "./credential-hooks.ts";
import { canStartLogin, credentialHold, expireCommandCredential, startCredentialLogin } from "./credentials.ts";
import { baseName, executedCommands, failureHint, rememberExecuted, type ExecutedCommand, type OutcomeReason } from "../commands/command-record.ts";
import { commandRateLimited, commandFailedElsewhere, commandSucceeded, learnedTrouble, pluginRecognized } from "../../../loops/improve/command-learning.ts";
import type { CommandOutcomeCall } from "../../../../packages/plugin-sdk/credential.ts";
import { alreadyResumed, waitForCredential } from "./credential-wait.ts";
import { recordIncident } from "../../base/diagnostics/incidents.ts";
import { digest, executableName, field, operationWho } from "../commands/operation-policy.ts";

import type { ToolContext } from "../../tools/context.ts";
import { remoteGit } from "../git/git-command.ts";
import { reachesHost } from "../git/git-host.ts";
import { nameForOthers, OWNER, userName } from "../../../core/users.ts";
import { beneficiaryFor, runBeneficiary } from "../../identity/run-subjects.ts";

export function reportable(ctx: ToolContext) {
  return ctx.actor === "agent" && !!ctx.runId && !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest" && ctx.commandHomeUser !== null &&
    (ctx.commandHomeUser ?? OWNER) === beneficiaryFor(ctx);
}

/**
 * A turn of the owner's assistant answering a colleague who is not an omem user (a group the owner is in,
 * sessions.ts `guestTurn`): it has no command login of its own. A command a credential plugin declares
 * runs on the owner's login only after the owner approves that call (command-gate.ts).
 */
export async function guestCredential(ctx: ToolContext, name: string, args: string[] = []) {
  if (ctx.commandHomeUser !== null || ctx.actor !== "agent" || !ctx.runId || (ctx.role === "guest" && !(await operationWho(ctx)).guestSpec) || ctx.shadow || (ctx.view && !ctx.view.liveCommands) || ctx.boardAccess ||
      beneficiaryFor(ctx) !== OWNER) return undefined;
  return credentialCommand(name, args);
}

/**
 * A member's run whose AI backend borrows the owner's login (the run is in the owner's HOME or sandbox):
 * the AI quota is the owner's, but a command a credential plugin declares still uses the requester's
 * own login, read or write, in his account sandbox. Without his login he is asked to log in; only a
 * read-only command with the owner fallback on may use the owner's.
 */
export function borrowedAiLogin(ctx: ToolContext) {
  const requester = beneficiaryFor(ctx);
  return requester !== OWNER && ctx.commandHomeUser === OWNER && ctx.actor === "agent" && !!ctx.runId &&
    !ctx.shadow && !ctx.boardAccess && !ctx.view && ctx.role !== "guest";
}

export const outcomeSchema = z.object({
  command: z.string().min(1).max(100), args: z.array(z.string().max(100_000)).max(10_000),
  code: z.number().int(), output: z.string().max(COMMAND_OUTPUT_LIMIT), cwd: z.string().max(4000).optional(),
  stdout: z.string().max(Math.ceil(COMMAND_FULL_OUTPUT_LIMIT / 3) * 4).optional(),
  stderr: z.string().max(Math.ceil(COMMAND_FULL_OUTPUT_LIMIT / 3) * 4).optional(),
}).strict();

/**
 * The declaration this invocation belongs to: same executable, and of those that name a subcommand
 * prefix the longest one the arguments start with; one without a prefix takes the rest. A Git login
 * for certain `hosts` is passed over by a call whose address is on another one.
 */
export function credentialCommand(name: string, args: string[] = []) {
  let best: { method: ReturnType<typeof credentialMethods>[number]; command: CredentialCommand } | undefined;
  let depth = -1;
  const parsed = credentialArgs(args);
  for (const method of credentialMethods()) {
    for (const command of method.provides.commands) {
      if (executableName(command.name) !== executableName(name)) continue;
      if (command.hosts && !reachesHost(command.hosts, args)) continue;
      const d = command.subcommand?.length ?? 0;
      if (d <= depth || (command.subcommand && !parsed.matches({ subcommand: command.subcommand }))) continue;
      best = { method, command };
      depth = d;
    }
  }
  return best;
}

export function credentialArgs(args: readonly string[]) {
  const options = new Map<string, string | true>();
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break;
    const flag = /^--?([\w-]+)(?:=([\s\S]*))?$/.exec(arg);
    if (flag) {
      const next = args[i + 1];
      options.set(flag[1]!, flag[2] ?? (next !== undefined && !next.startsWith("-") ? next : true));
    }
  }
  // Words that are not options; `value` when the word may be the value of the option right before it.
  const words = args.flatMap((a, i) => a.startsWith("-") ? [] : [{ word: a, value: i > 0 && /^--?[\w-]+$/.test(args[i - 1]!) }]);
  /** The subcommand starts at the first word, or after global options and their values (`--site cn log …`). */
  function subcommandAt(sub: string[]) {
    for (let k = 0; k + sub.length <= words.length; k++) {
      if (sub.every((w, j) => words[k + j]!.word === w)) return true;
      if (!words[k]!.value) return false;
    }
    return false;
  }
  function matches(match: NonNullable<CredentialCommand["readOnly"]>[number]) {
    if (match.subcommand && !subcommandAt(match.subcommand)) return false;
    if (match.args && (match.args.length !== args.length || match.args.some((w,i) => w !== args[i]))) return false;
    return Object.entries(match.options ?? {}).every(([k,v]) => typeof v === "boolean" ? v === options.has(k) : v === options.get(k));
  }
  return { matches, options };
}

/** Switches that take no value in most command-line tools: the word after one is not its value. */
const SWITCHES = new Set(["json", "j", "debug", "verbose", "quiet", "yes", "dry-run", "no-color", "pretty", "nomask"]);

/**
 * The first `n` words of the subcommand, for showing a call to people (`acme-cli --site cn --json config get`
 * shows as `config get`): option values are left out, a word after a common switch is kept.
 */
export function commandWords(args: string[], n = 2) {
  const end = args.indexOf("--");
  const list = end < 0 ? args : args.slice(0, end);
  const words = list.filter((a, i) => {
    if (a.startsWith("-")) return false;
    const flag = i > 0 ? /^--?([\w-]+)$/.exec(list[i - 1]!) : null;
    return !flag || SWITCHES.has(flag[1]!);
  });
  return (words.length ? words : list.filter((a) => !a.startsWith("-"))).slice(0, n);
}

export function commandResource(command: CredentialCommand, args: string[], { matches, options } = credentialArgs(args)) {
  for (const { match, key } of command.resource ?? []) {
    if (!matches(match)) continue;
    let complete = true;
    const resource = key.replace(/\{option\.([\w-]+)\}/g, (_, opt: string) => {
      const value = options.get(opt);
      if (typeof value === "string" && value) return value;
      complete = false;
      return "";
    });
    if (complete && resource.length <= 1024) return resource;
  }
}

/** Dynamic invocations have no command-wide resource. An absent resource stays unknown. */
export function callResource(command: CredentialCommand, args: string[], operation?: DescribedOperation | null) {
  return operation?.dynamic ? operation.resource : commandResource(command, args);
}

type CheckedRead = Awaited<ReturnType<typeof credentialReadOnly>> & { operation: DescribedOperation | null };
const noRetry = {
  inactive: "凭据插件已停用",
  dynamic: "这次操作需要插件单独确认",
  restricted: "这项操作不允许借用登录",
  notRead: "无法确认这条命令只读",
  legacy: "插件只提供了原有的只读回调",
  resource: "无法确定要核验的资源",
  precheck: "凭据插件没有提供读取权限预检",
} as const;
type ReadBlock = keyof typeof noRetry;

/** Use the same criteria for the agent's explanation and the actual resource loan. */
function readTarget(entry: NonNullable<ReturnType<typeof credentialCommand>>, args: string[], checked: CheckedRead):
  { resource: string; blocked?: never } | { resource?: never; blocked: ReadBlock } {
  if (entry.method.signal.aborted) return { blocked: "inactive" };
  if (checked.operation?.lendable === false) return { blocked: "restricted" };
  if (!checked.read) return { blocked: "notRead" };
  if (!checked.declared && !checked.operation) return { blocked: "legacy" };
  const resource = callResource(entry.command, args, checked.operation);
  if (!resource) return { blocked: "resource" };
  return entry.method.precheck ? { resource } : { blocked: "precheck" };
}

export function readResource(entry: NonNullable<ReturnType<typeof credentialCommand>>, args: string[], checked: CheckedRead) {
  return readTarget(entry, args, checked).resource;
}

function parseObject(s: string): object | undefined {
  try {
    const data: unknown = JSON.parse(s);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch { /* The command may also print human-readable diagnostics. */ }
}
// A line that wraps the JSON in text, as some tools print errors: `错误: {...} (errno=401)`.
function embeddedObject(line: string) {
  const start = line.indexOf("{"), end = line.lastIndexOf("}");
  return start >= 0 && end > start ? parseObject(line.slice(start, end + 1)) : undefined;
}
const matches = (json: object, p: CredentialOutcome) => {
  const value = field(json, p.json);
  if ("contains" in p) return typeof value === "string" && value.includes(p.contains);
  return "present" in p ? value !== undefined && value !== null && value !== "" : value === p.equals;
};
// Existing plugin declarations also support a JSON object embedded in one line (e.g. errno diagnostics).
function declaredFailure(command: CredentialCommand, output: string, frame: object | undefined) {
  if (!command.outcomes) return;
  let json: object | undefined = frame;
  if (!json) {
    // Never salvage a row from an array, a partial frame, or a guide's example.
    // A single timestamped error can wrap the declared object. Its tag is not a JSON array.
    const diagnostic = output.trim().replace(/^\[[\dT:. +Z-]{4,64}\][ \t]+(?=(?:error|fatal)[ \t]*[:：][ \t]*\{[^\r\n]*\}$)/i, "");
    if (commandDocumentation(output) || /^\s*(?:\{|\[\s*(?:[{"\[\]\d-]|$))/m.test(diagnostic)) return;
    for (const line of output.split("\n").reverse()) if (!line.startsWith("[omem]") && (json = embeddedObject(line))) break;
  }
  if (json && command.outcomes) {
    // In the order the plugin declared them; `applyUrl` and `applyHosts` are settings, not reasons.
    const reasons = ["unauthenticated", "expired", "denied"] as const;
    for (const reason of Object.keys(command.outcomes).filter((k): k is typeof reasons[number] => (reasons as readonly string[]).includes(k))) {
      if (!command.outcomes[reason]?.some(p => matches(json!, p))) continue;
      // Several places where the tool may put the link (one per kind of failure): the first that holds one.
      const paths = [command.outcomes.applyUrl ?? []].flat();
      let applyUrl: string | null = null;
      for (const path of paths) if ((applyUrl = applicationUrl(field(json, path)))) break;
      const credential = reason === "denied" ? undefined : command.outcomes[reason]!.find(p => matches(json!, p))!.credential;
      return { reason, applyUrl, ...(credential && { credential }) };
    }
  }
}
/** A discarded top-level error (a guide, a trailing fragment) cannot prove a refusal.
 * It also makes a zero exit insufficient to update this account's access record. */
function discardedFailure(command: CredentialCommand, output: string) {
  if (!output.includes("{")) return false;
  let last: Record<string, unknown> | undefined;
  outputFrame(output, frame => { last = frame; });
  return !!last && !!(declaredFailure(command, output, last) || commandError(output, 0, last));
}

/** Without `applyHosts` every http(s) link stays allowed, as before; with it, only those hosts and their `*.` subdomains. */
export function applyHostAllowed(command: Pick<CredentialCommand, "outcomes">, url: string) {
  const hosts = command.outcomes?.applyHosts;
  if (!hosts?.length) return true;
  let host: string;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return hosts.some(h => {
    const want = h.toLowerCase();
    return want.startsWith("*.") ? host.endsWith(want.slice(1)) && host.length > want.length - 1 : host === want;
  });
}
export function classifyFailure(command: CredentialCommand, output: string, failed = false) {
  const frame = resultFrame(output, 1);
  const declared = declaredFailure(command, output, frame);
  const common = (!declared || (declared.reason === "denied" && !declared.applyUrl)) && failed ? commandError(output, 1, frame) : undefined;
  if (declared) return declared.reason === "denied" && !declared.applyUrl && common?.reason === "denied"
    ? { ...declared, applyUrl: common.applyUrl } : declared;
  return { reason: common?.reason ?? "failed", applyUrl: common?.applyUrl ?? null };
}

/**
 * A member's write command his own login had no permission for, by member, credential kind, executable and exact
 * arguments, for a day: running the very same command again asks the owner whether it may run on his
 * login this once (credential-execution.ts ownerWriteExecution). Kept in memory: after a restart the
 * member's login is simply tried first again.
 */
const deniedWrites = new Map<string, number>();
const DENIED_WRITE_MS = 86_400_000;
const deniedKey = (user: string, kind: string, command: string, args: string[]) => digest([user, kind, executableName(command), args]);
export function deniedWrite(user: string, kind: string, command: string, args: string[]) {
  const at = deniedWrites.get(deniedKey(user, kind, command, args));
  return !!at && Date.now() - at < DENIED_WRITE_MS;
}
export function clearDeniedWrite(user: string, kind: string, command: string, args: string[]) { deniedWrites.delete(deniedKey(user, kind, command, args)); }

/** Only for explaining a failure. Git lends the SSH connection separately, never the whole command on this basis. */
export function gitRemoteRead(command: string, args: string[]) {
  return executableName(command) === "git" && remoteGit(args, "read");
}

/** A gate card that also lends the owner's login is bound to one complete invocation. */
export function writeLoanKey(runId: string, member: string, kind: string, command: string, args: string[], cwd: string) {
  return digest([runId, member, kind, executableName(command), args, cwd]);
}

/** Why a credential command failed, as the plugin (its outcome hook or declared outcomes) or the agent's report (report_command_trouble) say. */
export type CommandTrouble = { reason: "denied" | "expired" | "unauthenticated"; applyUrl: string | null; resource?: string; credential?: string;
  /** Host-only identity of the original execution while the plugin reviews the report. */
  reportOf?: string;
  dynamicDenial?: ExecutedCommand["dynamicDenial"];
  /** Only the agent read it that way; the plugin had no opinion. */
  unconfirmed?: true };

type Method = ReturnType<typeof credentialMethods>[number];
export function sameDynamicRead(previous: NonNullable<ExecutedCommand["dynamicDenial"]>, method: Method, current: DescribedOperation | null) {
  return previous.registration === method.signal && !method.signal.aborted && !!method.precheck &&
    current?.dynamic && current.effect === "read" && current.lendable !== false && current.op === previous.op && current.resource === previous.resource;
}
/**
 * The login a failure is about: the command's own credential, or another credential of the same plugin the
 * outcome names (a tool's second sign-in for some features). An unknown id falls back to the command's own.
 */
export function troubleLogin(method: Method, trouble: { reason?: string; credential?: string }): Method {
  if (!trouble.credential || (trouble.reason !== "unauthenticated" && trouble.reason !== "expired")) return method;
  return credentialMethods().find(m => m.plugin === method.plugin && m.kind === `${m.plugin}:${trouble.credential}`) ?? method;
}
export { executedCommands, type ExecutedCommand } from "../commands/command-record.ts";

/**
 * The plugin's own code on a finished call (`outcome`), when it has the hook: its answer, or null for none.
 * `reported`: the agent's reading of it (report_command_trouble), for the plugin to confirm or correct.
 */
export async function pluginOutcome(app: App, entry: NonNullable<ReturnType<typeof credentialCommand>>, call: { holder: string; runId: string; command: string; args: string[]; cwd?: string; code: number; output: string },
  reported?: NonNullable<CommandOutcomeCall["reported"]>, description?: DescribedOperation | null) {
  const { method, command } = entry;
  if (!command.outcome) return null;
  const member = await runBeneficiary(app, call.runId);
  const input = { command: call.command, argv: [...call.args], cwd: call.cwd ?? "", member, runId: call.runId,
    code: call.code, output: call.output, holder: call.holder, ...(reported ? { reported } : {}) };
  const described = description === undefined ? await describeCall(app, entry, input) : description;
  const verdict = await credentialOutcomeCall(app, method, command.outcome, describedCall(input, described));
  if (!verdict || method.signal.aborted) return null;
  return { ...verdict, applyUrl: verdict.reason === "denied" ? applicationUrl(verdict.applyUrl) : null,
    credential: verdict.reason === "expired" || verdict.reason === "unauthenticated" ? verdict.credential : undefined };
}

/**
 * onBehalf: the run works as this person with their consent (rules/run-as.ts): their login is waited for like one's own.
 * `verdict`: the agent's reading of a failure omem did not recognize (credential-report.ts), acted on as if the
 * plugin had said so (the plugin's hook was asked about the report first); the execution itself was recorded when it ended.
 */
export async function credentialOutcome(app: App, user: string, runId: string, req: z.infer<typeof outcomeSchema> & { retryOf?: string; expectedMethod?: Method }, remind = true, onBehalf = false,
  verdict?: CommandTrouble, reported = Date.now()): Promise<{ reason?: OutcomeReason; applyUrl?: string | null; notice?: string; why?: string; unrecognized?: boolean; executionId?: string;
    /** The login the failure is about when it is not the command's own credential (troubleLogin). */
    login?: Method }> {
  const entry = credentialCommand(req.command, req.args);
  // Host executions know which registration ran the command. An empty result for an unregistered
  // wrapper command must never stand for a successful loan, including after a plugin reload.
  if (req.expectedMethod && entry?.method !== req.expectedMethod) return { reason: "failed" };
  if (!entry) return {};
  const { method, command } = entry;
  // Reserve the original result's place in the bounded history before any plugin can yield.
  // It cannot be reported or retried until classified. A late verdict never re-inserts an evicted result.
  const execution = { holder: user, command: req.command, args: req.args, cwd: req.cwd ?? "",
    code: req.code, output: req.output, plugin: method.kind, sandbox: false, remind, onBehalf };
  const pending = verdict || req.retryOf ? undefined : rememberExecuted(runId, { ...execution, reason: "failed", loginBlocked: true });
  const seen = { plugin: method.kind, program: baseName(req.command), argsHash: pending?.key ?? digest(req.args), holder: user, runId };
  const current = () => {
    const latest = executedCommands(runId, req.command).find(e => e.key === seen.argsHash);
    return !!latest && latest.executionId === (pending?.executionId ?? req.retryOf ?? verdict?.reportOf) && !(req.retryOf && latest.reported);
  };
  const superseded = { reason: "failed" as const, notice: "执行结果已变化或已过期，请以最新结果为准。" };
  const record = (reason?: OutcomeReason) => {
    // Only a successful internal retry replaces the requester's original error.
    if (!pending) return req.retryOf && !reason ? rememberExecuted(runId, execution) : undefined;
    pending.reason = reason;
    delete pending.loginBlocked;
    return pending;
  };
  const memberFallback = user !== OWNER && app.config.credentials.ownerFallback;
  const canAskOwner = remind && memberFallback;
  const member = command.describe ? await runBeneficiary(app, runId) : user;
  const call = { command: req.command, argv: req.args, cwd: req.cwd ?? "", member, runId };
  const described = command.describe ? await describeCall(app, entry, call) : null;
  if (verdict?.dynamicDenial && !sameDynamicRead(verdict.dynamicDenial, method, described))
    return { reason: "failed", notice: "插件或查询范围已变化，未按报告处理。" };
  // The plugin's code first; without an answer from it, the declared JSON fields.
  const hook = verdict ? null : await pluginOutcome(app, entry, { holder: user, runId, command: req.command, args: req.args, cwd: req.cwd, code: req.code, output: req.output }, undefined, described);
  if (method.signal.aborted) return { reason: "failed" };
  const frame = !verdict && (!hook || hook.reason === "denied" && !hook.applyUrl) ? resultFrame(req.output, req.code) : undefined;
  const declared = !hook && !verdict && (req.code !== 0 || settled(req.output)) ? declaredFailure(command, req.output, frame) : undefined;
  const common = !verdict && (!hook || hook.reason === "denied" && !hook.applyUrl) ? executionError(req, frame) : undefined;
  // The exit status may come from the last program in a pipe. A genuine error envelope is
  // not success; conversely, a value in a successful row may not invalidate a login.
  const declaredResult = declared && (req.code !== 0 || declared.reason === "denied" || common) ? declared : undefined;
  const succeeded = !verdict && (hook ? hook.reason === "ok" : req.code === 0 && !declaredResult && !common);
  if (!current()) return succeeded && pending ? {} : superseded;
  if (hook && hook.reason !== "ok" && hook.reason !== "failed") await pluginRecognized(app, seen.plugin, seen.program, req.output);
  if (!verdict && !hook && !declaredResult && (common?.limited || (req.code !== 0 && !common?.definitive && commandRateLimited(req.output)))) {
    const recorded = record("failed");
    if (recorded) recorded.loginBlocked = true;
    return { reason: "failed", notice: "服务限流，稍后再试。保留当前登录和权限记录。" };
  }
  // Keep resource lending separate from the bounded owner fallback that a nonzero
  // member failure could already use before its diagnostic was recognized.
  let diagnosticDenial: ReadBlock | undefined;
  let sharedReadRetry = false;
  if (common?.reason === "denied" && !priorMessageDenial(frame, req.code) && !verdict && !hook && !declaredResult) {
    if (described?.dynamic) diagnosticDenial = "dynamic";
    else {
      const memberRetry = req.code !== 0 && !req.retryOf && !onBehalf && memberFallback &&
        app.config.credentials.lending === "auto" && user === await runBeneficiary(app, runId);
      const checked = await credentialReadOnly(app, entry, call, described, memberRetry);
      diagnosticDenial = readTarget(entry, req.args, { ...checked, operation: described }).blocked;
      sharedReadRetry = memberRetry && (diagnosticDenial === "legacy" || diagnosticDenial === "resource" || diagnosticDenial === "precheck");
    }
  }
  // An authentication error is evidence about this request, not the account. Only
  // a matching, previously confirmed login example can ask the credential to check itself.
  const learned = described?.dynamic || verdict || hook || declaredResult || (common?.definitive && !common.authentication) ? null :
    await learnedTrouble(app, { ...seen, code: req.code, output: req.output }, common?.authentication ? ["expired", "unauthenticated"] : undefined);
  if (method.signal.aborted) return { reason: "failed" };
  if (!current()) return succeeded && pending ? {} : superseded;
  const resource = (verdict ?? hook)?.resource ?? callResource(command, req.args, described);
  if (succeeded) {
    record();
    if (resource && !described?.dynamic && !declared && (hook || (frame ? !ambiguousStatus(req.output, frame) : !discardedFailure(command, req.output))))
      await recordAccess(app, method.kind, resource, user, true, runId); // Submission alone is not a verified read.
    await run(app.db, "update credential_holds set last_used_at=? where user_id=? and kind=?", now(), user, method.kind);
    await commandSucceeded(app, seen, async (holder) => !["expired", "missing"].includes((await credentialHold(app, holder, method.kind)).state));
    return {};
  }
  const result: { reason: OutcomeReason; applyUrl: string | null; why?: string; credential?: string } = verdict ?? (hook && hook.reason !== "ok" ? { reason: hook.reason, applyUrl: hook.applyUrl, why: hook.why, credential: hook.credential }
    : declaredResult ?? (learned ? { reason: learned.kind, applyUrl: learned.applyUrl, why: learned.why }
    : { reason: diagnosticDenial ? "failed" : common?.reason ?? "failed", applyUrl: common?.applyUrl ?? null }));
  // Fill a missing application link only from a matching denial, never from arbitrary output.
  if (!verdict && result.reason === "denied" && !result.applyUrl && common?.reason === "denied") result.applyUrl = common.applyUrl;
  // A link read from the output (declared fields, the common reading, a learned example or the agent's report)
  // may only point where the plugin says applications are made; its own hook's link is its own word.
  const hookLink = !verdict && hook && hook.reason !== "ok" ? hook.applyUrl : null;
  if (result.applyUrl && result.applyUrl !== hookLink && !applyHostAllowed(command, result.applyUrl)) result.applyUrl = null;
  // A newly recognized diagnostic must not suppress a dynamic plugin's report hook. Only the
  // original plugin can confirm the refusal, and only for this same command and resource.
  const review = diagnosticDenial === "dynamic" && req.code !== 0 && !req.retryOf && !onBehalf && command.outcome && method.precheck &&
    described?.effect === "read" && described.lendable !== false && described.resource && user === member
    ? { registration: method.signal, op: described.op, resource: described.resource } : undefined;
  const recorded = verdict ? undefined : record(diagnosticDenial && !review ? "denied" : result.reason);
  if (recorded && result.reason === "failed") {
    if (review) recorded.dynamicDenial = review;
    recorded.loginBlocked = !review && (!!hook || !!common?.definitive);
    recorded.failedEnvelope = req.code === 0 && !!common && !recorded.loginBlocked;
  }
  if (!verdict) await commandFailedElsewhere(app, seen, req.output);
  if (!current()) return superseded;
  if (result.reason === "failed") {
    if (diagnosticDenial) {
      const url = user === await runBeneficiary(app, runId) ? result.applyUrl : null;
      const message = `当前账号没有这个资源的权限。${noRetry[diagnosticDenial]}，` +
        (sharedReadRetry ? "不能按资源选择出借人。" : "不满足自动换登录重查的条件。");
      if (recorded && sharedReadRetry) recorded.sharedReadRetry = true;
      await recordIncident(app, { area: "command", code: "access", severity: "warn", runId, message,
        fingerprint: `access:${method.kind}:${command.name}:${diagnosticDenial}`, detail: { command: command.name, blocked: diagnosticDenial } });
      if (!current()) return superseded;
      return { reason: "failed", applyUrl: url, ...(sharedReadRetry && { executionId: recorded?.executionId }),
        notice: message + (recorded?.dynamicDenial ? failureHint(runId, recorded) : "") + (url ? `可以前往 ${new URL(url).host} 申请：${url}` : "") };
    }
    // A plugin can explain a local failure without expiring the shared credential. Keep a lender's
    // diagnostics out of the requester's command output, even on the fallback path.
    if (hook?.reason === "failed" && hook.why)
      return user === await runBeneficiary(app, runId) ? { ...result, notice: hook.why } : { reason: "failed" };
    if (!hook && !declaredResult && common?.authentication)
      return { reason: "failed", notice: "这条命令未通过认证，不能据此判断账号已过期。" };
    if (!hook && !declaredResult && common?.network)
      return { reason: "failed", notice: "网络或服务暂时不可用，保留当前登录和权限记录。" };
    if (!hook && !declaredResult && common?.definitive)
      return { reason: "failed", notice: "命令返回了错误，未确认是账号或权限问题。" };
    const hint = recorded && !recorded.loginBlocked ? failureHint(runId, recorded) : undefined;
    // An explicit plugin verdict is authoritative, even when its exit code says otherwise.
    return { ...result, ...(!hook && !common?.definitive && { unrecognized: true, executionId: recorded?.executionId }), ...(hint && { notice: hint }) };
  }
  let notice: string | undefined;
  const login = troubleLogin(method, result);
  const { credential: _, unconfirmed, dynamicDenial: _review, reportOf: _original, ...shown } = result as CommandTrouble & typeof result;
  if (result.reason === "expired" || result.reason === "unauthenticated") {
    const method = login;
    // A conversation is stuck on it: omem starts the login now (the card carries the official link)
    // and the conversation goes on once it works (credential-wait.ts). Otherwise only a reminder.
    const requester = await runBeneficiary(app, runId);
    const stop = (notice: string) => {
      if (recorded) { recorded.reason = "failed"; recorded.reported = true; }
      return { reason: "failed" as const, notice };
    };
    if (result.credential && result.credential !== method.id)
      return stop("插件指定的独立登录没有登记。本次命令失败，没有改动其他账号，也不自动重跑。");
    if (await alreadyResumed(app, user, method.kind, runId, requester))
      return stop(`${method.name}恢复后，命令仍报未认证。这项请求已停止自动续跑；请核对命令实际使用的登录环境。`);
    if (!current()) return superseded;
    let waits = false, renews = false;
    const status = await expireCommandCredential(app, user, method, async (renewable) => {
      renews = renewable;
      // Do not create a continuation, even temporarily, for a command-only rejection.
      waits = remind && (user === requester || user === OWNER || onBehalf) && await canStartLogin(app, user, method) && await waitForCredential(app, user, method.kind, runId, requester);
      return remind && (!waits || renews);
    }, reported, unconfirmed);
    if (status !== "confirmed") {
      const detail = status === "valid" ? `${method.name}刚检查过登录，是有效的。本次命令被拒绝，不是登录过期的充分依据。`
        : status === "unknown" ? `${method.name}的登录检查没有确认账号失效。` : `${method.name}正在更新登录或已发生变化。`;
      return stop((user === requester ? detail : "") + "本次命令仍然失败，保留原始错误；不重新登录，也不自动重跑。");
    }
    if (renews) {
      if (remind) notice = `${method.name}的访问令牌不可用，omem 会先自动续签。不要让对方重新登录；只有续签凭据确认失效才会发授权通知。`;
    } else if (waits) {
      dbTurn(() => startCredentialLogin(app, user, method.kind, `运行 ${command.name} 时${method.name}报告${result.reason === "expired" ? "登录过期" : "没有登录"}。`))
        .catch(() => { /* Reported to them by the login itself. */ }); await dbBegun();
      notice = `已把${method.name}的登录链接发给${await userName(app, user)}，授权完成后这段对话会自动接着做。不要自己发起登录，也不要为等授权设唤醒或轮询；先把这次没查到的告诉对方。`;
    }
  }
  if (result.reason === "denied") {
    for (const scope of new Set([resource, described?.dynamic ? described.resource : undefined])) {
      if (!current()) return superseded;
      if (scope) await recordAccess(app, method.kind, scope, user, false, runId, result.applyUrl ?? undefined);
    }
  }
  if (result.reason === "denied" && canAskOwner) {
    const description = described;
    const { read } = await credentialReadOnly(app, entry, call, description, false);
    if (!current()) return superseded;
    if (!read && !description && gitRemoteRead(command.name, req.args)) {
      notice = "远端仓库拒绝了读取。请核对仓库地址和读取权限。";
    } else if (!read && description?.lendable !== false) {
      for (const [key, at] of deniedWrites) if (Date.now() - at >= DENIED_WRITE_MS) deniedWrites.delete(key);
      deniedWrites.set(deniedKey(user, method.kind, command.name, req.args), Date.now());
      const effect = description?.effect === "unknown" ? "还未认定这条命令的性质。" : "这是写操作。";
      notice = (notice ? notice + " " : "") + `${effect}可以先让${await userName(app, user)}自己申请权限；要请${await nameForOthers(app, OWNER)}用他的${method.name}执行这一次，就原样再运行同一条命令，omem 会发卡片请他批准（只对这一次有效）。`;
    }
  }
  if (!current()) return superseded;
  const said = [learned?.notice, notice].filter(Boolean).join(" ");
  const out = { ...shown, ...(login !== method && { login }) };
  return said ? { ...out, notice: said } : out;
}
